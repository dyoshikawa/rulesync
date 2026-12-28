import { basename, dirname, isAbsolute, join, posix, relative, resolve } from "node:path";

import {
  ROVODEV_CONFIG_FILE_NAME,
  ROVODEV_DIR,
  ROVODEV_MCP_FILE_NAME,
} from "../../constants/rovodev-paths.js";
import type { SharedWritePath } from "../../lib/shared-file-derive.js";
import { ValidationResult } from "../../types/ai-file.js";
import { isMcpServers } from "../../types/mcp.js";
import { ToolFile } from "../../types/tool-file.js";
import type { ToolTarget } from "../../types/tool-targets.js";
import { formatError } from "../../utils/error.js";
import {
  pathEscapesRoot,
  readFileContentOrNull,
  resolvedPathEscapesRoot,
  splitPathSegments,
  toPosixPath,
} from "../../utils/file.js";
import { blankBom } from "../../utils/jsonc.js";
import type { Logger } from "../../utils/logger.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";
import { isPlainObject, isRecord, isStringArray } from "../../utils/type-guards.js";
import {
  ROVODEV_CONFIG_SHARED_FILE_KEY,
  applySharedConfigPatch,
  parseSharedConfig,
} from "../shared/shared-config-gateway.js";
import { RulesyncMcp } from "./rulesync-mcp.js";
import {
  ToolMcp,
  ToolMcpForDeletionParams,
  ToolMcpFromFileParams,
  ToolMcpFromRulesyncMcpParams,
  ToolMcpParams,
  ToolMcpSettablePaths,
} from "./tool-mcp.js";

function parseRovodevMcpJson(
  fileContent: string,
  relativeDirPath: string,
  relativeFilePath: string,
  configErrorName: string,
): Record<string, unknown> {
  const configPath = join(relativeDirPath, relativeFilePath);
  let parsed: unknown;
  try {
    parsed = JSON.parse(blankBom(fileContent));
  } catch (error) {
    throw new Error(
      `Failed to parse ${configErrorName} MCP config at ${configPath}: ${formatError(error)}`,
      {
        cause: error,
      },
    );
  }
  // `isPlainObject` (not `isRecord`) rejects class instances for
  // prototype-pollution hardening; `JSON.parse` always yields a plain object.
  if (!isPlainObject(parsed)) {
    throw new Error(
      `Failed to parse ${configErrorName} MCP config at ${configPath}: expected a JSON object`,
    );
  }
  return parsed;
}

/**
 * Rovodev MCP: `~/.rovodev/mcp.json` (global) and the repo-committed project
 * `.rovodev/mcp.json` documented by the Bitbucket Cloud Agentic Pipelines
 * guide ("Register your MCP server in `.rovodev/mcp.json`", referenced via
 * `mcp.mcpConfigPath`). Same shape as Cursor: { mcpServers: { ... } }.
 * A server the canonical config marks `disabled: true` is still written here
 * and switched off through `mcp.disabledMcpServers` in the sibling
 * `config.yml` — the file Rovo Dev actually consults for disabling.
 */

/**
 * Rovo Dev documents the per-server transport key as `transport`, with the
 * values `stdio` | `http` | `sse`. Canonical rulesync configs spell it `type`,
 * so translate rather than passing the canonical key through — Rovo Dev has no
 * documented `type` alias.
 *
 * @see https://support.atlassian.com/rovo/docs/connect-to-an-mcp-server-in-rovo-dev-cli/
 */
const CANONICAL_TO_ROVODEV_TRANSPORT: Record<string, string> = {
  stdio: "stdio",
  local: "stdio",
  http: "http",
  "streamable-http": "http",
  sse: "sse",
};

const ROVODEV_TO_CANONICAL_TRANSPORT: Record<string, string> = {
  stdio: "stdio",
  http: "http",
  sse: "sse",
};

const REMOTE_TRANSPORTS: ReadonlySet<string> = new Set(["http", "streamable-http", "sse", "ws"]);

// Own properties only: a server declaring `__proto__` would otherwise resolve to
// `Object.prototype` and land in the config as a transport value.
function lookupTransport(map: Record<string, string>, key: string): string | undefined {
  return Object.hasOwn(map, key) ? map[key] : undefined;
}

/**
 * Read the "put this server's own instructions into the agent's prompt" flag
 * off an unfiltered canonical entry, under either spelling. `undefined` means
 * the entry says nothing, which is Rovo Dev's own default.
 *
 * The flag is a **tri-state**, not a switch that only exists when on. Atlassian
 * inverted the default on 2026-09-02: a server's instructions are now surfaced
 * when the key is absent or `true`, and `false` is what suppresses them — the
 * opposite of the opt-in wording this adapter was first written against, where
 * absent and `false` meant the same thing. So `false` has to travel end to end;
 * collapsing it away is what makes a suppression impossible to author, and
 * erases one on import.
 *
 * The canonical key decides whenever it is present, the way codex resolves the
 * same two-spelling conflict for `experimental_environment`. OR-ing the two
 * would make an explicit `rovodevEnableInstructions: false` lose to a stale
 * `enable_instructions: true` copied out of Atlassian's docs — fail-open, on
 * the one key whose whole purpose is a trust decision.
 *
 * A non-boolean under either spelling reads as `undefined` rather than as a
 * suppression: Rovo Dev surfaces the instructions for anything that is not
 * `false`, so writing `false` there would invent a restriction the tool is not
 * applying. (The canonical key is a strict boolean in the schema, so only the
 * raw spelling can carry one.)
 *
 * `isPlainObject` rather than `isRecord`: this walks a user-supplied key set,
 * so a `constructor` entry must not resolve up the prototype chain.
 */
function readEnableInstructions(rawServer: unknown): boolean | undefined {
  if (!isPlainObject(rawServer)) {
    return undefined;
  }
  const canonical = rawServer.rovodevEnableInstructions;
  if (canonical !== undefined) {
    return typeof canonical === "boolean" ? canonical : undefined;
  }
  const raw = rawServer.enable_instructions;
  return typeof raw === "boolean" ? raw : undefined;
}

function toRovodevServer({
  name,
  server,
  logger,
  productName,
}: {
  name: string;
  server: Record<string, unknown>;
  logger?: Logger;
  productName: string;
}): Record<string, unknown> | null {
  // `disabled` is dropped from the entry: `mcp.json` has no such key. The
  // toggle itself is written to `mcp.disabledMcpServers` in `config.yml` by
  // `getAuxiliaryFiles`, so the server definition survives and can be
  // re-enabled without re-authoring it.
  const { type, transport, disabled: _disabled, rovodevEnableInstructions, ...rest } = server;
  // Authored as `rovodevEnableInstructions` (or as the raw spelling, which
  // `fromRulesyncMcp` normalizes onto it) and written under Rovo Dev's own
  // name. Both booleans are written: since 2026-09-02 `false` is the only
  // spelling that suppresses a third-party server's instructions, and an
  // absent key surfaces them. Writing only `true` would leave the suppression
  // with no way to be expressed at all.
  if (typeof rovodevEnableInstructions === "boolean") {
    rest.enable_instructions = rovodevEnableInstructions;
  }
  const declared =
    typeof transport === "string" ? transport : typeof type === "string" ? type : undefined;
  if (declared === undefined) {
    return rest;
  }
  const mapped = lookupTransport(CANONICAL_TO_ROVODEV_TRANSPORT, declared);
  if (mapped === undefined) {
    // `ws` is the only canonical transport Rovo Dev has no equivalent for.
    // Skip the whole entry rather than emit one whose transport is anyone's
    // guess, matching the Kimi Code adapter over the same vocabulary.
    logger?.warn(
      `${productName} MCP: skipping "${name}" because the "${declared}" transport is unsupported.`,
    );
    return null;
  }
  return { ...rest, transport: mapped };
}

function fromRovodevServer(server: Record<string, unknown>): Record<string, unknown> {
  const { transport, enable_instructions: enableInstructions, ...rest } = server;
  // Lifted onto the canonical key so the next generate writes it again rather
  // than losing it, and so `getMcpServers()` keeps it out of the other targets
  // — the raw spelling would be stripped there and vanish on the round trip.
  // Either boolean is carried, `false` above all: it is the value that keeps a
  // third-party server's instructions out of the prompt, so dropping it would
  // make an import → generate round-trip switch that suppression back on. A
  // non-boolean is left behind, since Rovo Dev reads only `false` as "do not
  // surface" and the canonical field is a strict boolean.
  if (typeof enableInstructions === "boolean") {
    rest.rovodevEnableInstructions = enableInstructions;
  }
  if (typeof transport !== "string") {
    return rest;
  }
  const mapped = lookupTransport(ROVODEV_TO_CANONICAL_TRANSPORT, transport);
  // A value outside Rovo Dev's vocabulary (a typo, or one Atlassian adds later)
  // is dropped rather than carried over: the canonical transport field is a
  // strict enum, so writing it through would make `.rulesync/mcp.json` fail to
  // parse on the next run — for every target, not just this one.
  return mapped === undefined ? rest : { ...rest, type: mapped };
}

/**
 * Read the sibling `config.yml` (same scope root as `mcp.json`) and return the
 * parsed document, `null` when the file does not exist. A malformed file
 * **throws**: the disable toggle lives here, so pretending a broken file says
 * nothing would silently re-enable servers on import and leave disabled ones
 * running on generate — both flip a security toggle the wrong way.
 */
async function readRovodevConfigYaml({
  outputRoot,
  layout,
}: {
  outputRoot: string;
  layout: RovodevMcpLayout;
}): Promise<Record<string, unknown> | null> {
  const content = await readFileContentOrNull(
    join(outputRoot, layout.dir, ROVODEV_CONFIG_FILE_NAME),
  );
  if (content === null) {
    return null;
  }
  return parseSharedConfig({
    format: "yaml",
    fileContent: content,
    filePath: join(layout.dir, ROVODEV_CONFIG_FILE_NAME),
  });
}

/**
 * The MCP JSON file an import may safely read after considering Rovo Dev's
 * sibling config.yml. The relative path remains available for parse errors and
 * for the ToolFile metadata returned by fromFile.
 */
type RovodevMcpImportPath = {
  filePath: string;
  relativeDirPath: string;
  relativeFilePath: string;
};

/**
 * Either the scope-appropriate absolute path a pointer resolves to, or the
 * warning to log when its shape does not fit the given scope at all
 * (home-anchored in project scope, a bare relative path in global scope).
 */
type McpConfigCandidateResult = { path: string } | { rejectionMessage: string };

/**
 * Decide the absolute path a configured `mcpConfigPath` would name in the
 * given scope, without yet checking whether that path stays inside it. Split
 * out of resolveRovodevMcpImportPath so each function's branching stays
 * within the project's complexity budget.
 */
function resolveMcpConfigCandidatePath({
  outputRoot,
  global,
  normalizedPath,
  configuredPath,
  layout,
}: {
  outputRoot: string;
  global: boolean;
  normalizedPath: string;
  configuredPath: string;
  layout: RovodevMcpLayout;
}): McpConfigCandidateResult {
  if (global && normalizedPath.startsWith("~/")) {
    return { path: resolve(outputRoot, normalizedPath.slice(2)) };
  }
  if (!global && normalizedPath.startsWith("~/")) {
    // `resolve()` never expands `~` — left unchecked, this would fall through
    // to the plain relative-path case below and join `~` as a literal
    // directory name, producing a path that is technically "in scope" (no
    // `..`, not absolute) but guaranteed not to exist. That would silently
    // import an empty config instead of warning and falling back to the real
    // one, so it is rejected here the same way every other unsupported shape
    // is.
    return {
      rejectionMessage:
        `${layout.productName} MCP: mcp.mcpConfigPath is ${quoteValueForWarning(configuredPath)} in project scope. ` +
        `A home-anchored path cannot be imported as part of a project, so importing ` +
        `${join(layout.dir, ROVODEV_MCP_FILE_NAME)} instead.`,
    };
  }
  if (isAbsolute(normalizedPath)) {
    return { path: resolve(normalizedPath) };
  }
  if (!global) {
    return { path: resolve(outputRoot, normalizedPath) };
  }
  return {
    rejectionMessage:
      `${layout.productName} MCP: mcp.mcpConfigPath is ${quoteValueForWarning(configuredPath)} in global scope. ` +
      `Only home-anchored or absolute paths can be imported safely, so importing ` +
      `${join(layout.dir, ROVODEV_MCP_FILE_NAME)} instead.`,
  };
}

/**
 * Resolve the active Rovo Dev MCP config without following a pointer outside
 * the import scope. The implementation is deliberately separate from
 * fromFile: it keeps path-policy decisions testable without changing the
 * public ToolMcp contract.
 */
async function resolveRovodevMcpImportPath({
  outputRoot,
  global,
  config,
  logger,
  layout,
}: {
  outputRoot: string;
  global: boolean;
  config: Record<string, unknown> | null;
  logger?: Logger;
  layout: RovodevMcpLayout;
}): Promise<RovodevMcpImportPath> {
  const fallback: RovodevMcpImportPath = {
    filePath: join(outputRoot, layout.dir, ROVODEV_MCP_FILE_NAME),
    relativeDirPath: layout.dir,
    relativeFilePath: ROVODEV_MCP_FILE_NAME,
  };
  const mcp = config && isRecord(config.mcp) ? config.mcp : {};
  const configuredPath = mcp.mcpConfigPath;

  if (configuredPath === undefined || configuredPath === null) {
    // Without a pointer Rovo CLI reads the global `mcp.json` anyway, so the
    // fallback is the right file and there is nothing to caution about.
    if (!pointerRestatesDefault({ global, layout })) {
      logger?.warn(
        `${layout.productName} MCP: mcp.mcpConfigPath is unset in ${join(layout.dir, ROVODEV_CONFIG_FILE_NAME)}. ` +
          `Importing ${join(layout.dir, ROVODEV_MCP_FILE_NAME)}, which may not be the file ${layout.productName} reads.`,
      );
    }
    return fallback;
  }
  if (typeof configuredPath !== "string" || configuredPath.trim() === "") {
    logger?.warn(
      `${layout.productName} MCP: mcp.mcpConfigPath in ${join(layout.dir, ROVODEV_CONFIG_FILE_NAME)} must be a ` +
        `non-empty string. Importing ${join(layout.dir, ROVODEV_MCP_FILE_NAME)} instead.`,
    );
    return fallback;
  }

  const normalizedPath = normalizeMcpConfigPathValue(configuredPath.trim());
  const candidateResult = resolveMcpConfigCandidatePath({
    outputRoot,
    global,
    normalizedPath,
    configuredPath,
    layout,
  });
  if ("rejectionMessage" in candidateResult) {
    logger?.warn(candidateResult.rejectionMessage);
    return fallback;
  }
  const candidatePath = candidateResult.path;

  const relativePath = relative(resolve(outputRoot), candidatePath);
  if (
    relativePath === "" ||
    splitPathSegments(normalizedPath).includes("..") ||
    pathEscapesRoot(relativePath) ||
    (await resolvedPathEscapesRoot({ rootPath: outputRoot, targetPath: candidatePath }))
  ) {
    logger?.warn(
      `${layout.productName} MCP: mcp.mcpConfigPath is ${quoteValueForWarning(configuredPath)}, which is outside ` +
        `the import scope or traverses a symbolic link. Importing ${join(layout.dir, ROVODEV_MCP_FILE_NAME)} instead.`,
    );
    return fallback;
  }

  return {
    filePath: candidatePath,
    relativeDirPath: dirname(relativePath),
    relativeFilePath: basename(relativePath),
  };
}

function isEmptyConfigValue(value: unknown): boolean {
  return (
    value === "" ||
    (Array.isArray(value) && value.length === 0) ||
    (isRecord(value) && Object.keys(value).length === 0)
  );
}

/**
 * The `mcp` block of `config.yml`, or `null` for a value that is not a mapping.
 * An empty `[]` or `""` says nothing, so it reads as an empty mapping.
 */
function readMcpBlock(config: Record<string, unknown> | null): Record<string, unknown> | null {
  const mcpBlock = config?.mcp ?? {};
  if (isRecord(mcpBlock)) {
    return mcpBlock;
  }
  return isEmptyConfigValue(mcpBlock) ? {} : null;
}

/**
 * `mcp.disabledMcpServers` split into what rulesync understands (`names`) and
 * what it has to leave as written: the non-string items of a list (`others`,
 * e.g. an unquoted `- stdio:npx:`, which YAML reads as a mapping), or a value
 * nothing can be merged into (`unreadable` says why). An empty `{}` or `""`
 * switches nothing off, so it reads as an empty list.
 */
function readDisabledList(config: Record<string, unknown> | null): {
  names: string[];
  others: unknown[];
  unreadable?: string;
} {
  const mcpBlock = readMcpBlock(config);
  if (mcpBlock === null) {
    return { names: [], others: [], unreadable: "the mcp block is not a mapping" };
  }
  const value = mcpBlock.disabledMcpServers ?? [];
  if (!Array.isArray(value)) {
    return {
      names: [],
      others: [],
      ...(!isEmptyConfigValue(value) && { unreadable: "mcp.disabledMcpServers is not a list" }),
    };
  }
  return {
    names: value.filter((item): item is string => typeof item === "string"),
    others: value.filter((item) => typeof item !== "string"),
  };
}

/**
 * Puts the merged list back into the `mcp` block. What rulesync does not
 * understand is the user's: it is never dropped or rewritten.
 */
function writeDisabledList({
  mcpBlock,
  names,
  others,
  unreadable,
  productName,
  logger,
}: {
  mcpBlock: Record<string, unknown>;
  names: readonly string[];
  others: readonly unknown[];
  unreadable?: string;
  productName: string;
  logger?: Logger;
}): void {
  if (unreadable || others.length > 0) {
    logger?.warn(
      `${productName} MCP: keeping ${unreadable ? "the value of" : "the non-string items in"} ` +
        `mcp.disabledMcpServers as written — rulesync cannot read ${unreadable ? "it as a list" : "them"}.`,
    );
  }
  if (unreadable) {
    return;
  }
  if (names.length + others.length > 0) {
    mcpBlock.disabledMcpServers = [...names, ...others];
  } else {
    delete mcpBlock.disabledMcpServers;
  }
}

/**
 * The `mcp.disabledMcpServers` identifier parts Rovo CLI uses for a stdio
 * server: `stdio:<command>:<args>`, with the arguments space-joined. A server
 * with a remote endpoint or non-stdio transport, without a string `command`,
 * or with malformed `args` has no stdio identifier rulesync can match.
 */
function stdioServerIdentifierParts(
  server: Record<string, unknown>,
): { full: string; bare?: string } | null {
  if (server.url !== undefined || server.httpUrl !== undefined) {
    return null;
  }
  const declared =
    typeof server.transport === "string"
      ? server.transport
      : typeof server.type === "string"
        ? server.type
        : undefined;
  if (declared !== undefined && REMOTE_TRANSPORTS.has(declared)) {
    return null;
  }
  const { command, args } = server;
  if (typeof command !== "string" || command === "") {
    return null;
  }
  if (args !== undefined && !isStringArray(args)) {
    return null;
  }
  const prefix = `stdio:${command}`;
  if (args === undefined || args.length === 0) {
    return { full: `${prefix}:`, bare: prefix };
  }
  return { full: `${prefix}:${args.join(" ")}` };
}

function collectFullStdioIdentifiers(servers: Iterable<unknown>): Set<string> {
  const fullIdentifiers = new Set<string>();
  for (const server of servers) {
    if (!isPlainObject(server)) {
      continue;
    }
    const parts = stdioServerIdentifierParts(server);
    if (parts !== null) {
      fullIdentifiers.add(parts.full);
    }
  }
  return fullIdentifiers;
}

function stdioServerIdentifiers(
  server: Record<string, unknown>,
  fullIdentifiers?: ReadonlySet<string>,
): string[] {
  const parts = stdioServerIdentifierParts(server);
  if (parts === null) {
    return [];
  }
  // Accept the bare form too when no other server uses that exact string as
  // its full identifier: Rovo CLI's exact spelling for a command with no
  // arguments is not documented, and Windows paths contain colons.
  if (parts.bare !== undefined && !fullIdentifiers?.has(parts.bare)) {
    return [parts.full, parts.bare];
  }
  return [parts.full];
}

function isRovoMcpServerIdentifier(entry: string): boolean {
  return entry.startsWith("stdio:") || entry.startsWith("url:");
}

function formatQuotedWarningList(names: readonly string[]): string {
  return names.map((name) => quoteValueForWarning(name)).join(", ");
}

/** Reports what an import could not take over from `mcp.disabledMcpServers`. */
function warnUnappliedDisabledEntries({
  collidingNames,
  servers,
  disabledEntries,
  matchedEntries,
  layout,
  logger,
}: {
  collidingNames: readonly string[];
  servers: Record<string, unknown>;
  disabledEntries: readonly string[];
  matchedEntries: ReadonlySet<string>;
  layout: RovodevMcpLayout;
  logger?: Logger;
}): void {
  if (collidingNames.length > 0) {
    const isSingle = collidingNames.length === 1;
    logger?.warn(
      `${layout.productName} MCP: importing ${formatQuotedWarningList(collidingNames)} as enabled — the ` +
        `mcp.disabledMcpServers entry that may name ${isSingle ? "it" : "them"} is also the full identifier of ` +
        `another server, which is imported as disabled instead. Set "disabled": true in .rulesync/mcp.jsonc ` +
        `if ${isSingle ? "it" : "they"} should be off.`,
    );
  }

  const plainNameEntries: string[] = [];
  let unmatchedCount = 0;
  for (const entry of disabledEntries) {
    if (matchedEntries.has(entry)) {
      continue;
    }
    if (!isRovoMcpServerIdentifier(entry) && Object.hasOwn(servers, entry)) {
      plainNameEntries.push(entry);
    } else {
      unmatchedCount += 1;
    }
  }

  const uniquePlainNames = [...new Set(plainNameEntries)];
  if (uniquePlainNames.length > 0) {
    logger?.warn(
      `${layout.productName} MCP: mcp.disabledMcpServers lists ${formatQuotedWarningList(uniquePlainNames)} by name, ` +
        `which ${layout.productName} does not match; importing ${uniquePlainNames.length === 1 ? "it" : "them"} as enabled.`,
    );
  }
  if (unmatchedCount > 0) {
    logger?.warn(
      `${layout.productName} MCP: ${unmatchedCount} ${unmatchedCount === 1 ? "entry" : "entries"} in ` +
        `mcp.disabledMcpServers did not match any imported stdio server and ` +
        `${unmatchedCount === 1 ? "was" : "were"} not imported as disabled.`,
    );
  }
}

function overlayIdentifierDisabledServers({
  servers,
  disabledEntries,
  layout,
  logger,
}: {
  servers: Record<string, unknown>;
  disabledEntries: readonly string[];
  layout: RovodevMcpLayout;
  logger?: Logger;
}): void {
  const disabledIdentifiers = new Set(disabledEntries);
  // An empty `url` is no endpoint, and generate would read it as a remote one.
  const withoutEmptyUrls = (server: Record<string, unknown>): Record<string, unknown> =>
    Object.fromEntries(
      Object.entries(server).filter(
        ([key, value]) => !["url", "httpUrl"].includes(key) || (value !== "" && value !== null),
      ),
    );
  // Read as they will be imported, so that generate resolves a shared
  // identifier the same way.
  const fullIdentifiers = collectFullStdioIdentifiers(
    Object.values(servers)
      .filter(isPlainObject)
      .map((server) => fromRovodevServer(withoutEmptyUrls(server))),
  );
  const matchedEntries = new Set<string>();
  const collidingNames: string[] = [];
  for (const [name, server] of Object.entries(servers)) {
    if (!isPlainObject(server)) {
      continue;
    }
    // An entry names a server by its command and args alone. Whatever else the
    // server says, not matching it here would switch it back on.
    const { command, args } = server;
    const matching = stdioServerIdentifiers({ command, args }, fullIdentifiers).filter(
      (identifier) => disabledIdentifiers.has(identifier),
    );
    if (matching.length === 0) {
      const bare = stdioServerIdentifierParts({ command, args })?.bare;
      if (bare !== undefined && disabledIdentifiers.has(bare)) {
        collidingNames.push(name);
      }
      continue;
    }
    servers[name] = { ...withoutEmptyUrls(server), disabled: true };
    for (const identifier of matching) {
      matchedEntries.add(identifier);
    }
  }

  warnUnappliedDisabledEntries({
    collidingNames,
    servers,
    disabledEntries,
    matchedEntries,
    layout,
    logger,
  });
}

function warnReconciledIdentifierChanges({
  blockedEnabledServerNames,
  reenabledServerNames,
  removedIneffectiveNames,
  layout,
  logger,
}: {
  blockedEnabledServerNames: readonly string[];
  reenabledServerNames: readonly string[];
  removedIneffectiveNames: readonly string[];
  layout: RovodevMcpLayout;
  logger?: Logger;
}): void {
  if (blockedEnabledServerNames.length > 0) {
    logger?.warn(
      `${layout.productName} MCP: ${formatQuotedWarningList(blockedEnabledServerNames)} ` +
        `${blockedEnabledServerNames.length === 1 ? "shares" : "share"} a server identifier ` +
        `with a disabled server in mcp.disabledMcpServers, so ${layout.productName} will keep ` +
        `${blockedEnabledServerNames.length === 1 ? "it" : "them"} disabled.`,
    );
  }
  if (reenabledServerNames.length > 0) {
    logger?.warn(
      `${layout.productName} MCP: re-enabling ${formatQuotedWarningList(reenabledServerNames)} — the canonical config does not mark ` +
        `${reenabledServerNames.length === 1 ? "it" : "them"} disabled. Set "disabled": true in ` +
        `.rulesync/mcp.jsonc to keep a managed server off.`,
    );
  }
  if (removedIneffectiveNames.length > 0) {
    logger?.warn(
      `${layout.productName} MCP: removing ${formatQuotedWarningList(removedIneffectiveNames)} from mcp.disabledMcpServers — ` +
        `${layout.productName} matches those entries against its own server identifiers, not server names, ` +
        `so a name entry never disabled anything.`,
    );
  }
}

/**
 * Whether Rovo reads the `mcp.json` rulesync writes, going by the
 * `mcp.mcpConfigPath` this run leaves in place. While it does not, an entry of
 * `mcp.disabledMcpServers` is about a server in another file, so a managed
 * server that is enabled is no reason to remove it.
 */
function readsGeneratedMcpFile({
  mcpBlock,
  global,
  outputRoot,
  layout,
}: {
  mcpBlock: Record<string, unknown>;
  global: boolean;
  outputRoot: string;
  layout: RovodevMcpLayout;
}): boolean {
  const { kind } = classifyExistingPointer({
    existing: mcpBlock.mcpConfigPath,
    global,
    outputRoot,
    layout,
  });
  return (
    kind === "already-generated" || (kind === "unset" && pointerRestatesDefault({ global, layout }))
  );
}

function warnKeptDisabledEntries({
  serverNames,
  layout,
  logger,
}: {
  serverNames: readonly string[];
  layout: RovodevMcpLayout;
  logger?: Logger;
}): void {
  if (serverNames.length === 0) {
    return;
  }
  logger?.warn(
    `${layout.productName} MCP: keeping the mcp.disabledMcpServers entries that match ` +
      `${formatQuotedWarningList(serverNames)}, although the canonical config does not mark ` +
      `${serverNames.length === 1 ? "it" : "them"} disabled — mcp.mcpConfigPath does not name the generated ` +
      `${ROVODEV_MCP_FILE_NAME}, so the entries may switch off servers in the file ${layout.productName} reads.`,
  );
}

/**
 * The servers that make the pointer worth writing: ones Rovo Dev can actually
 * start. A disabled server does not count, nor does one with an unsupported
 * transport or with no endpoint at all — the canonical schema does not require
 * `command`/`url`, so an entry naming only its targets would otherwise be
 * enough to take the project off the global MCP config in exchange for nothing.
 */
function hasLiveServer({
  servers,
  layout,
}: {
  servers: Record<string, unknown>;
  layout: RovodevMcpLayout;
}): boolean {
  return Object.entries(servers).some(
    ([name, server]) =>
      isRecord(server) &&
      server.disabled !== true &&
      MCP_SERVER_ENDPOINT_KEYS.some((endpointKey) => server[endpointKey] !== undefined) &&
      toRovodevServer({ name, server, productName: layout.productName }) !== null,
  );
}

function reconcileIdentifierDisabledMcpServers({
  servers,
  existingDisabled,
  isGeneratedFileRead,
  layout,
  logger,
}: {
  servers: Record<string, unknown>;
  existingDisabled: readonly string[];
  isGeneratedFileRead: boolean;
  layout: RovodevMcpLayout;
  logger?: Logger;
}): string[] {
  const existingDisabledSet = new Set(existingDisabled);
  const fullIdentifiers = collectFullStdioIdentifiers(Object.values(servers));
  const enabledManagedNameSet = new Set<string>();
  const keptDisabledIdentifiers = new Set<string>();
  const addedDisabledIdentifiers = new Set<string>();
  const enabledIdentifierToServerNames = new Map<string, string[]>();

  for (const [name, rawServer] of Object.entries(servers)) {
    if (!isRecord(rawServer)) {
      continue;
    }
    if (toRovodevServer({ name, server: rawServer, productName: layout.productName }) === null) {
      continue;
    }
    const identifiers = stdioServerIdentifiers(rawServer, fullIdentifiers);
    if (rawServer.disabled === true) {
      const matched = identifiers.filter((identifier) => existingDisabledSet.has(identifier));
      if (matched.length > 0) {
        const fullIdentifier = identifiers[0];
        for (const identifier of matched) {
          keptDisabledIdentifiers.add(identifier);
        }
        if (fullIdentifier !== undefined) {
          keptDisabledIdentifiers.add(fullIdentifier);
          if (!existingDisabledSet.has(fullIdentifier)) {
            addedDisabledIdentifiers.add(fullIdentifier);
          }
        }
      }
      continue;
    }
    enabledManagedNameSet.add(name);
    for (const identifier of identifiers) {
      const names = enabledIdentifierToServerNames.get(identifier);
      if (names !== undefined) {
        names.push(name);
      } else {
        enabledIdentifierToServerNames.set(identifier, [name]);
      }
    }
  }

  const blockedEnabledServerNames = [
    ...new Set(
      [...keptDisabledIdentifiers].flatMap(
        (identifier) => enabledIdentifierToServerNames.get(identifier) ?? [],
      ),
    ),
  ];
  const removedIdentifierEntries = existingDisabled.filter(
    (entry) => enabledIdentifierToServerNames.has(entry) && !keptDisabledIdentifiers.has(entry),
  );
  const reenabledServerNames = [
    ...new Set(
      removedIdentifierEntries.flatMap((entry) => enabledIdentifierToServerNames.get(entry) ?? []),
    ),
  ];
  const removedIneffectiveNames = [
    ...new Set(
      existingDisabled.filter(
        (entry) => enabledManagedNameSet.has(entry) && !isRovoMcpServerIdentifier(entry),
      ),
    ),
  ];

  warnReconciledIdentifierChanges({
    blockedEnabledServerNames,
    reenabledServerNames: isGeneratedFileRead ? reenabledServerNames : [],
    removedIneffectiveNames: isGeneratedFileRead ? removedIneffectiveNames : [],
    layout,
    logger,
  });
  if (!isGeneratedFileRead) {
    warnKeptDisabledEntries({ serverNames: reenabledServerNames, layout, logger });
  }

  const entriesToRemove = new Set(
    isGeneratedFileRead ? [...removedIdentifierEntries, ...removedIneffectiveNames] : [],
  );
  return [
    ...new Set([
      ...existingDisabled.filter((entry) => !entriesToRemove.has(entry)),
      ...addedDisabledIdentifiers,
    ]),
  ].toSorted();
}

/**
 * The value `mcp.mcpConfigPath` needs so Rovo Dev reads the `mcp.json` rulesync
 * writes for the scope being generated. A config-file value, not a filesystem
 * path, so it is always POSIX-separated.
 *
 * Project scope names the repo-relative file. Global scope has to be
 * home-anchored instead: `~/.rovodev/config.yml` is read from whatever
 * directory Rovo Dev is started in, so a bare `.rovodev/mcp.json` there would
 * resolve against the current project. `~` is the spelling Atlassian's own
 * documented default uses.
 */
function mcpConfigPointer({
  global,
  layout,
}: {
  global: boolean;
  layout: RovodevMcpLayout;
}): string {
  return global
    ? posix.join("~", layout.dir, ROVODEV_MCP_FILE_NAME)
    : posix.join(layout.dir, ROVODEV_MCP_FILE_NAME);
}

/**
 * The other file name Atlassian documents as the `mcpConfigPath` default —
 * `~/.rovodev/mcp_config.json` in the settings reference, against
 * `~/.rovodev/mcp.json` in the MCP guide. Rulesync never writes it, but it has
 * to look before naming its own: if the settings reference is the spelling in
 * force, whatever lives here is what Rovo Dev reads today, and `mcpConfigPath`
 * replaces that file rather than merging with it.
 */
const ROVODEV_ALTERNATE_MCP_FILE_NAME = "mcp_config.json";

/**
 * Where one Rovo CLI generation keeps its MCP files, and the names its
 * messages use. Rovo Dev CLI (`rovodev`) reads `.rovodev/`; its successor Rovo
 * CLI (`rovo`) reads `~/.rovo/`. Each class picks one through
 * {@link RovodevMcp.layout}.
 */
export type RovodevMcpLayout = {
  toolTarget: ToolTarget;
  /** The config folder, relative to the output root. */
  dir: string;
  /** The shared-config key of `config.yml` in {@link RovodevMcpLayout.dir}. */
  configSharedFileKey: string;
  /** The product name messages start with. */
  productName: string;
  /** The product name used in MCP JSON parse errors. */
  configErrorName: string;
  /**
   * A second `mcpConfigPath` default the product's docs name, if any (see
   * {@link ROVODEV_ALTERNATE_MCP_FILE_NAME}).
   */
  alternateMcpFileName: string | undefined;
  /**
   * Whether the product's own `mcpConfigPath` default is the global `mcp.json`
   * rulesync writes, so the global pointer only restates it. Rovo CLI's is
   * (`rovo mcp` opens `~/.rovo/mcp.json`); Rovo Dev's docs disagree about theirs.
   */
  globalMcpFileIsDefault: boolean;
  /**
   * Whether the product matches `mcp.disabledMcpServers` entries against server
   * names. Rovo CLI matches them against its own server identifier (for a stdio
   * server, `stdio:<command>:<args>`), so a name written there switches nothing
   * off: a disabled stdio server is only written to `mcp.json` when its
   * identifier is already in `mcp.disabledMcpServers`, and otherwise left out.
   */
  disablesServersByName: boolean;
};

const ROVODEV_MCP_LAYOUT: RovodevMcpLayout = {
  toolTarget: "rovodev",
  dir: ROVODEV_DIR,
  configSharedFileKey: ROVODEV_CONFIG_SHARED_FILE_KEY,
  productName: "Rovo Dev",
  configErrorName: "Rovodev",
  alternateMcpFileName: ROVODEV_ALTERNATE_MCP_FILE_NAME,
  globalMcpFileIsDefault: false,
  disablesServersByName: true,
};

/**
 * Whether the pointer for this scope names the file the product reads anyway,
 * so writing it, or finding it left with no servers, changes nothing.
 */
function pointerRestatesDefault({
  global,
  layout,
}: {
  global: boolean;
  layout: RovodevMcpLayout;
}): boolean {
  return global && layout.globalMcpFileIsDefault;
}

/**
 * Describe what the user would lose by pointing `mcpConfigPath` at the global
 * `mcp.json`, or `null` when there is nothing in the way.
 *
 * Only a file that can be shown to hold nothing answers `null`. One that
 * cannot be read, cannot be parsed, or carries a shape rulesync does not
 * recognize all count as in the way for the same reason: none of them can be
 * shown to be empty, and taking a user's whole global MCP config away is not a
 * decision to make on a guess. An unreadable file answers rather than throwing,
 * so a directory or a permission error at that path costs the run one decision
 * instead of every target's MCP output.
 */
async function describeDisplacedGlobalServers({
  outputRoot,
  layout,
}: {
  outputRoot: string;
  layout: RovodevMcpLayout;
}): Promise<string | null> {
  const alternateFileName = layout.alternateMcpFileName;
  if (alternateFileName === undefined) {
    return null;
  }
  const label = posix.join("~", layout.dir, alternateFileName);
  // A reason clause, not a whole message: the two callers put it in sentences
  // that need different endings, since one is talking to a user whose
  // `mcpConfigPath` is unset and the other to one who already has a value.
  // Each of them says what to do when the file turns out to hold nothing the
  // user needs, which this answer cannot rule out either way.
  const cannotRuleOut = (reason: string): string =>
    `${label} ${reason}, so the servers it holds cannot be ruled out`;
  let content: string | null;
  try {
    content = await readFileContentOrNull(join(outputRoot, layout.dir, alternateFileName));
  } catch {
    return cannotRuleOut("exists but cannot be read");
  }
  if (content === null) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(blankBom(content));
  } catch {
    return cannotRuleOut("exists but cannot be parsed");
  }
  if (!isPlainObject(parsed)) {
    return cannotRuleOut("exists but does not have the expected shape");
  }
  if (!isPlainObject(parsed.mcpServers)) {
    // `{}` is affirmatively empty. Anything else — servers under a key
    // rulesync does not know, or an `mcpServers` that is not a mapping — is
    // the same epistemic position as a file that cannot be parsed.
    return Object.keys(parsed).length === 0
      ? null
      : cannotRuleOut("exists but does not have the expected shape");
  }
  const names = Object.keys(parsed.mcpServers);
  return names.length === 0 ? null : `${label} defines ${names.join(", ")}`;
}

/**
 * The keys that make an entry in `mcp.json` something Rovo Dev can start:
 * a local process, or a remote endpoint under either spelling the canonical
 * config accepts.
 */
const MCP_SERVER_ENDPOINT_KEYS = ["command", "url", "httpUrl"] as const;

function normalizeMcpConfigPathValue(value: string): string {
  return toPosixPath(value).replace(/^\.\//, "");
}

/**
 * Every way one of Rovo Dev's MCP files can be spelled and still resolve to
 * that file. In project scope that is the repo-relative path and the absolute
 * one. In global scope `outputRoot` *is* the home directory,
 * so an already-expanded absolute path is recognized without asking the OS,
 * alongside the `~` form Atlassian's own documented default uses. Treating
 * either as "somewhere else" would report a file as unread while Rovo Dev is
 * reading it, and would miss the stale-pointer warning in the other direction.
 *
 * A home directory of `/` is why the absolute form falls back rather than
 * joining against an emptied string: `posix.join("", tail)` would yield the
 * bare repo-relative `.rovodev/<file>`, the one value global scope has to keep
 * reporting as wrong.
 */
function mcpFileSpellings({
  fileName,
  global,
  outputRoot,
  layout,
}: {
  fileName: string;
  global: boolean;
  outputRoot: string;
  layout: RovodevMcpLayout;
}): string[] {
  const tail = posix.join(layout.dir, fileName);
  if (!global) {
    return [tail, posix.join(toPosixPath(resolve(outputRoot)), tail)];
  }
  const home = toPosixPath(outputRoot).replace(/\/+$/, "");
  return [posix.join("~", tail), posix.join(home || "/", tail)];
}

/**
 * The environment-variable spellings a shell or a hand edit can leave in
 * `mcpConfigPath`. They are kept apart from {@link mcpFileSpellings} because
 * nothing in Atlassian's documentation says Rovo Dev expands variables in this
 * setting — unlike `~`, which its own documented default relies on. Calling
 * them correct would silence the one user whose pointer resolves to a literal
 * `$HOME` directory and reads no servers at all, so they get a message of
 * their own instead.
 */
function envVarMcpFileSpellings({
  fileName,
  layout,
}: {
  fileName: string;
  layout: RovodevMcpLayout;
}): string[] {
  const tail = posix.join(layout.dir, fileName);
  return [`$HOME/${tail}`, `\${HOME}/${tail}`];
}

type ExistingPointerClassification =
  | { kind: "unset" }
  | { kind: "already-generated" }
  | { kind: "documented-default" }
  | { kind: "env-var-spelling" }
  | { kind: "unrelated" };

/**
 * Classify the existing `mcpConfigPath` without deciding how to report it.
 * Keep the known-file checks in this order: the generated file is valid in
 * either scope, while the documented default and environment-variable
 * spellings are global-only alternatives that need their own warnings.
 */
export function classifyExistingPointer({
  existing,
  global,
  outputRoot,
  layout = ROVODEV_MCP_LAYOUT,
}: {
  existing: unknown;
  global: boolean;
  outputRoot: string;
  layout?: RovodevMcpLayout;
}): ExistingPointerClassification {
  // `mcpConfigPath:` with no value is a YAML null.
  if (existing === undefined || existing === null) return { kind: "unset" };

  const normalized =
    typeof existing === "string" ? normalizeMcpConfigPathValue(existing) : undefined;
  const namesFile = (fileName: string): boolean =>
    normalized !== undefined &&
    mcpFileSpellings({ fileName, global, outputRoot, layout }).includes(normalized);

  if (namesFile(ROVODEV_MCP_FILE_NAME)) return { kind: "already-generated" };
  if (
    global &&
    layout.alternateMcpFileName !== undefined &&
    namesFile(layout.alternateMcpFileName)
  ) {
    return { kind: "documented-default" };
  }
  if (
    global &&
    normalized !== undefined &&
    envVarMcpFileSpellings({ fileName: ROVODEV_MCP_FILE_NAME, layout }).includes(normalized)
  ) {
    return { kind: "env-var-spelling" };
  }
  return { kind: "unrelated" };
}

/**
 * Point `mcp.mcpConfigPath` at the `mcp.json` rulesync writes for this scope,
 * and report whether the block gained a value it did not already carry.
 *
 * Rovo Dev's `mcpConfigPath` defaults to a file under the user's home
 * directory, so a repo-committed `.rovodev/mcp.json` is inert until the active
 * config points at it — the Bitbucket Agentic Pipelines guide documents
 * registering the server and setting the pointer as two required steps.
 *
 * Global scope needs the pointer too, because Atlassian's own two pages
 * disagree about what the default is: the settings reference documents
 * `~/.rovodev/mcp_config.json`, while the MCP guide has servers registered in
 * `~/.rovodev/mcp.json`. Under the first spelling the global file rulesync
 * writes is never read at all, so naming it explicitly is what makes the
 * outcome the same either way — the pointer states the file rulesync owns
 * rather than betting on which default is in force.
 *
 * That same disagreement is why global scope withholds the pointer when
 * `~/.rovodev/mcp_config.json` holds servers of its own. If the settings
 * reference is right, those are the servers Rovo Dev is running today, and
 * naming `mcp.json` instead would drop every one of them on every project on
 * the machine — rulesync does not write that file, so it could neither import
 * them first nor put them back. The pointer is left for the user to set once
 * they have moved what they want to keep, and the situation is reported.
 *
 * The pointer names one config rather than merging with the default, so it is
 * written only when this project actually has a Rovo Dev server to run — a
 * server that targets `rovodev` and is not disabled. Otherwise `mcp.json` is
 * generated empty, and pointing at it would take away the user's global
 * servers for this repository in exchange for nothing.
 *
 * That condition can also stop holding after the fact, once the last server is
 * removed from the canonical config or switched off. Rulesync does not take
 * the pointer back out — it cannot tell its own past value from a user who
 * typed the same string — but it says so, since the file is now a live setting
 * that resolves to nothing.
 *
 * A pointer the user aimed somewhere else is theirs, not ours: overwriting it
 * would silently redirect Rovo Dev away from a file they chose. It is named in
 * a warning instead, because the generated `mcp.json` is unread while it
 * stands. One value earns its own message: `~/.rovodev/mcp_config.json`, which
 * the settings reference documents as the default and which Rovo Dev may
 * therefore have written itself. That user is exactly the one this pointer
 * exists for, so the message tells them what to change and whether that file
 * holds anything they would lose by changing it.
 *
 * Whatever the outcome, it is logged: writing the pointer turns servers that
 * were generated-but-never-read into servers Rovo Dev actually spawns, and
 * points it away from the global MCP config, so it is not something to do
 * quietly.
 *
 * @see https://support.atlassian.com/bitbucket-cloud/docs/rovo-dev-advanced-agentic-configuration/
 * @see https://support.atlassian.com/rovo/docs/manage-rovo-dev-cli-settings/
 */
/**
 * The three names one scope's messages need: the value to write, and the two
 * files as the user sees them — so a global-scope message does not report a
 * home-directory file by its repo-relative path.
 */
function pointerLabels({ global, layout }: { global: boolean; layout: RovodevMcpLayout }): {
  pointer: string;
  configLabel: string;
  mcpLabel: string;
} {
  const pointer = mcpConfigPointer({ global, layout });
  if (global) {
    return {
      pointer,
      configLabel: posix.join("~", layout.dir, ROVODEV_CONFIG_FILE_NAME),
      mcpLabel: pointer,
    };
  }
  return {
    pointer,
    configLabel: join(layout.dir, ROVODEV_CONFIG_FILE_NAME),
    mcpLabel: join(layout.dir, ROVODEV_MCP_FILE_NAME),
  };
}

/**
 * Report a `mcpConfigPath` sitting at the default Atlassian's settings
 * reference documents. It is not overwritten — it may well hold the user's
 * servers — but this is the user the pointer exists for, so the message says
 * what to change and what changing it would cost.
 *
 * Global-only by construction, not by the caller's discipline: the default it
 * reports and the file `describeDisplacedGlobalServers` opens are both under
 * the home directory, so taking a scope flag would let a future caller read a
 * repo-relative `.rovodev/mcp_config.json` and label it `~/...`.
 */
async function warnAtDocumentedDefault({
  existing,
  outputRoot,
  logger,
  layout,
}: {
  existing: unknown;
  outputRoot: string;
  logger?: Logger;
  layout: RovodevMcpLayout;
}): Promise<void> {
  const { pointer, configLabel, mcpLabel } = pointerLabels({ global: true, layout });
  const displaced = await describeDisplacedGlobalServers({ outputRoot, layout });
  logger?.warn(
    `${layout.productName} MCP: leaving mcp.mcpConfigPath as ${quoteValueForWarning(existing)} in ${configLabel}. ` +
      `That is the default Atlassian's settings reference documents, so it may be ${layout.productName}'s ` +
      `own value rather than one you chose — and while it stands, the generated ${mcpLabel} is ` +
      `never read. ` +
      (displaced === null
        ? `It defines no servers of its own, so setting mcp.mcpConfigPath to "${pointer}" costs ` +
          `nothing.`
        : // Ends on the change to make: this user already has a value, so a
          // closing "rulesync will leave your value alone" would read as
          // permission to do nothing, which is the outcome being warned about.
          `${displaced} — move the servers you want to keep into .rulesync/mcp.jsonc first, or ` +
          `none at all if it turns out to hold nothing you need, then change mcp.mcpConfigPath ` +
          `to "${pointer}".`),
  );
}

/**
 * Announce a pointer that was just written. Warned rather than noted in global
 * scope: the project pointer changes one repository, this one changes Rovo Dev
 * everywhere on the machine.
 *
 * Writing it is the moment Rovo Dev starts running the generated servers:
 * until now it read whichever file its default names, and the generated
 * `mcp.json` was inert — in project scope always, and in global scope whenever
 * the default is the `mcp_config.json` spelling. It also *replaces* that file
 * rather than merging with it, since `mcpConfigPath` names a single config.
 * Both are consequences worth stating out loud rather than applying silently.
 */
function announcePointer({
  global,
  logger,
  layout,
}: {
  global: boolean;
  logger?: Logger;
  layout: RovodevMcpLayout;
}): void {
  const { pointer, configLabel, mcpLabel } = pointerLabels({ global, layout });
  if (pointerRestatesDefault({ global, layout })) {
    logger?.info(
      `${layout.productName} MCP: setting mcp.mcpConfigPath to "${pointer}" in ${configLabel}, ` +
        `the file ${layout.productName} reads by default.`,
    );
    return;
  }
  const announcement =
    `${layout.productName} MCP: setting mcp.mcpConfigPath to "${pointer}" in ${configLabel}. ${layout.productName} will ` +
    `now launch the servers in ${mcpLabel}${global ? " on every project" : " for this project"} ` +
    `instead of the ones in the config its default names.`;
  if (global) {
    logger?.warn(announcement);
  } else {
    logger?.info(announcement);
  }
}

async function applyMcpConfigPointer({
  existingMcp,
  global,
  hasLiveServers,
  outputRoot,
  logger,
  layout,
}: {
  existingMcp: Record<string, unknown>;
  global: boolean;
  hasLiveServers: boolean;
  outputRoot: string;
  logger?: Logger;
  layout: RovodevMcpLayout;
}): Promise<boolean> {
  const { pointer, configLabel, mcpLabel } = pointerLabels({ global, layout });
  const existing = existingMcp.mcpConfigPath;
  const classification = classifyExistingPointer({ existing, global, outputRoot, layout });

  if (!hasLiveServers) {
    // An empty file the product would read anyway is just "no servers".
    if (
      classification.kind === "already-generated" &&
      !pointerRestatesDefault({ global, layout })
    ) {
      logger?.warn(
        `${layout.productName} MCP: mcp.mcpConfigPath in ${configLabel} points at ${mcpLabel}, which now has ` +
          `no enabled server. ${layout.productName} reads MCP servers from that file and nowhere else, so ` +
          `${global ? `${layout.productName} has` : "this project has"} no MCP servers at all until one ` +
          `targeting ${layout.toolTarget} is added back — remove the mcp.mcpConfigPath line to fall back to ` +
          `${global ? `${layout.productName}'s own default` : "the global config"}.`,
      );
    }
    return false;
  }

  switch (classification.kind) {
    case "unset": {
      const displaced = global
        ? await describeDisplacedGlobalServers({ outputRoot, layout })
        : null;
      if (displaced !== null) {
        logger?.warn(
          `${layout.productName} MCP: leaving mcp.mcpConfigPath unset in ${configLabel}, because ${displaced}. ` +
            `Atlassian documents that path and ${mcpLabel} as two different defaults for the ` +
            `setting, and mcpConfigPath names one config rather than merging, so pointing it at ` +
            `${mcpLabel} would stop those servers being read on every project. Move the ones you ` +
            `want to keep into .rulesync/mcp.jsonc — or none at all, if it turns out to hold ` +
            `nothing you need — then set mcp.mcpConfigPath to "${pointer}" yourself, which ` +
            `rulesync will not overwrite.`,
        );
        return false;
      }

      existingMcp.mcpConfigPath = pointer;
      announcePointer({ global, logger, layout });
      return true;
    }
    case "already-generated":
      return false;
    case "documented-default":
      await warnAtDocumentedDefault({ existing, outputRoot, logger, layout });
      return false;
    case "env-var-spelling":
      logger?.warn(
        `${layout.productName} MCP: mcp.mcpConfigPath in ${configLabel} is ${quoteValueForWarning(existing)}. That ` +
          `names ${mcpLabel} only if ${layout.productName} expands environment variables in this setting, ` +
          `which Atlassian does not document — if it does not, the path resolves literally and ` +
          `${layout.productName} reads no MCP servers at all. Write "${pointer}" instead, the form its own ` +
          `documented default uses.`,
      );
      return false;
    case "unrelated":
      logger?.warn(
        `${layout.productName} MCP: leaving mcp.mcpConfigPath as ${quoteValueForWarning(existing)} in ${configLabel}. ` +
          `${layout.productName} reads MCP servers from that path, so the generated ${mcpLabel} is unused until ` +
          `it is set to "${pointer}".`,
      );
      return false;
  }
}

/**
 * Auxiliary writer for the `mcp:` block of `.rovodev/config.yml` (project) /
 * `~/.rovodev/config.yml` (global). Carries `disabledMcpServers` — the key
 * Rovo Dev actually consults to switch a server off — plus `mcpConfigPath`,
 * which rulesync authors in either scope when the key is absent and there is
 * a server to run (see `applyMcpConfigPointer`). The block
 * is recomputed from the existing one, so user keys (`allowedMcpServers`,
 * ...), a `mcpConfigPath` the user aimed elsewhere, and disabled names for
 * servers rulesync does not manage all survive.
 */
class RovodevMcpConfigYaml extends ToolFile {
  override isDeletable(): boolean {
    // Shared with the permissions feature and the user's own settings; only
    // the `mcp` key is rulesync-managed here.
    return false;
  }

  validate(): ValidationResult {
    return { success: true, error: null };
  }
}

export class RovodevMcp extends ToolMcp {
  /**
   * The folder, target and product name this class reads and writes. The
   * `rovo` subclass swaps Rovo Dev's `.rovodev/` for Rovo CLI's `~/.rovo/`.
   */
  protected static readonly layout: RovodevMcpLayout = ROVODEV_MCP_LAYOUT;

  private readonly json: Record<string, unknown>;

  constructor(params: ToolMcpParams) {
    super(params);
    if (this.fileContent !== undefined) {
      const { configErrorName } = (this.constructor as typeof RovodevMcp).layout;
      this.json = parseRovodevMcpJson(
        this.fileContent,
        this.relativeDirPath,
        this.relativeFilePath,
        configErrorName,
      );
    } else {
      this.json = {};
    }
  }

  getJson(): Record<string, unknown> {
    return this.json;
  }

  override isDeletable(): boolean {
    return false;
  }

  static getSettablePaths(_options?: { global?: boolean }): ToolMcpSettablePaths {
    return {
      relativeDirPath: this.layout.dir,
      relativeFilePath: ROVODEV_MCP_FILE_NAME,
    };
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
    global = false,
    logger,
  }: ToolMcpFromFileParams): Promise<RovodevMcp> {
    const { layout } = this;
    const rovodevConfig = await readRovodevConfigYaml({ outputRoot, layout });
    const paths = await resolveRovodevMcpImportPath({
      outputRoot,
      global,
      config: rovodevConfig,
      logger,
      layout,
    });
    const fileContent = (await readFileContentOrNull(paths.filePath)) ?? '{"mcpServers":{}}';
    const json = parseRovodevMcpJson(
      fileContent,
      paths.relativeDirPath,
      paths.relativeFilePath,
      layout.configErrorName,
    );
    const newJson = { ...json, mcpServers: json.mcpServers ?? {} };

    // Rovo Dev disables servers by name through `mcp.disabledMcpServers` in
    // the sibling `config.yml`; Rovo CLI matches its own server identifiers
    // there instead (for a stdio server, `stdio:<command>:<args>`). Overlay
    // `disabled: true` on the entries the list actually switches off so import
    // round-trips the toggle into the canonical config. A malformed config.yml
    // or list throws here (fail-closed): importing past it would re-enable every
    // disabled server in the canonical config.
    const { names: disabledEntries, others, unreadable } = readDisabledList(rovodevConfig);
    if (unreadable !== undefined) {
      throw new Error(
        `Failed to import ${layout.productName} MCP config: ${unreadable} in ` +
          `${join(layout.dir, ROVODEV_CONFIG_FILE_NAME)}, so the servers it switches off are unknown.`,
      );
    }
    if (others.length > 0) {
      logger?.warn(
        `${layout.productName} MCP: mcp.disabledMcpServers in ${ROVODEV_CONFIG_FILE_NAME} ` +
          `has items that are not strings (quote each entry), so servers it was meant to disable may be imported as enabled.`,
      );
    }
    if (disabledEntries.length > 0 && isMcpServers(newJson.mcpServers)) {
      const servers = newJson.mcpServers as Record<string, unknown>;
      if (layout.disablesServersByName) {
        for (const name of disabledEntries) {
          // Own-property guard: a committed `__proto__` entry in
          // `disabledMcpServers` must not mutate the object's prototype.
          if (!Object.hasOwn(servers, name)) {
            continue;
          }
          const server = servers[name];
          if (isPlainObject(server)) {
            servers[name] = { ...server, disabled: true };
          }
        }
      } else {
        overlayIdentifierDisabledServers({ servers, disabledEntries, layout, logger });
      }
    }

    return new this({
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
  }: ToolMcpFromRulesyncMcpParams): Promise<RovodevMcp> {
    const { layout } = this;
    const paths = this.getSettablePaths({ global });

    const fileContent =
      (await readFileContentOrNull(
        join(outputRoot, paths.relativeDirPath, paths.relativeFilePath),
      )) ?? JSON.stringify({ mcpServers: {} }, null, 2);
    const json = parseRovodevMcpJson(
      fileContent,
      paths.relativeDirPath,
      paths.relativeFilePath,
      layout.configErrorName,
    );

    // The off-switch for disabled servers lives in the sibling `config.yml`
    // (written by `getAuxiliaryFiles`). When that file exists but cannot be
    // parsed, the toggle cannot be written — so a disabled server's runnable
    // definition must NOT be written either, or it would simply run
    // (fail-closed: restore the old skip for exactly those entries).
    let existingConfig: Record<string, unknown> | null = null;
    let blockedReason: string | null = null;
    try {
      existingConfig = await readRovodevConfigYaml({ outputRoot, layout });
    } catch {
      blockedReason = "config.yml cannot be parsed";
    }
    const disabledList = readDisabledList(existingConfig);
    if (disabledList.unreadable !== undefined) {
      blockedReason = `${disabledList.unreadable} in config.yml`;
    }
    const existingDisabledSet = new Set(disabledList.names);

    // Use getMcpServers() (not getJson()) so rulesync-only fields and
    // codex-only fields (`envVars`) are stripped before writing the
    // rovodev config. `rovodevEnableInstructions` is stripped by that same
    // pass — it must not reach the other targets — so the unfiltered source is
    // read back here to recover it for the target that owns it, the way codex
    // recovers `envVars` and musecode recovers `musecodeMode`.
    const canonicalServers = rulesyncMcp.getMcpServers();
    const fullIdentifiers = collectFullStdioIdentifiers(Object.values(canonicalServers));
    const mcpServers = Object.fromEntries(
      Object.entries(canonicalServers)
        .map(([name, server]) => {
          const rawServer = rulesyncMcp.getRawMcpServer(name);
          // Both spellings are accepted in `.rulesync/mcp.json`: the canonical
          // camelCase key, and Rovo Dev's own `enable_instructions` for anyone
          // copying an entry straight out of Atlassian's docs. `undefined`
          // means neither was authored, which is Rovo Dev's own default, so
          // nothing is written — `false` is a value in its own right here.
          const enableInstructions = readEnableInstructions(rawServer);
          const record: Record<string, unknown> = {
            ...(server as Record<string, unknown>),
            ...(enableInstructions !== undefined && {
              rovodevEnableInstructions: enableInstructions,
            }),
          };
          if (record.disabled === true && blockedReason !== null) {
            logger?.warn(
              `${layout.productName} MCP: skipping disabled server ${quoteValueForWarning(name)} because ${blockedReason}, ` +
                `so mcp.disabledMcpServers cannot be written to switch it off.`,
            );
            return null;
          }
          if (record.disabled === true && !layout.disablesServersByName) {
            const alreadyDisabledByIdentifier = stdioServerIdentifiers(
              record,
              fullIdentifiers,
            ).some((identifier) => existingDisabledSet.has(identifier));
            if (!alreadyDisabledByIdentifier) {
              logger?.warn(
                `${layout.productName} MCP: skipping disabled server ${quoteValueForWarning(name)}. ${layout.productName} matches ` +
                  `mcp.disabledMcpServers against its own server identifier, not the server name, so ` +
                  `rulesync cannot switch it off.`,
              );
              return null;
            }
          }
          const converted = toRovodevServer({
            name,
            server: record,
            logger,
            productName: layout.productName,
          });
          return converted === null ? null : ([name, converted] as const);
        })
        .filter((entry) => entry !== null),
    );

    // No warning accompanies `enable_instructions` any more. It used to name
    // every server written with `true`, back when that was the one write of
    // this adapter's that widened what steers the model. Since Atlassian
    // inverted the default on 2026-09-02, `true` restates what Rovo Dev does
    // for an absent key and grants nothing, while the value that changes
    // anything — `false` — restricts. Warning on `true` would report the
    // default state and bury nothing.
    const rovodevConfig = { ...json, mcpServers };

    return new this({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent: JSON.stringify(rovodevConfig, null, 2),
      validate,
      global,
    });
  }

  /**
   * `mcp.disabledMcpServers` lives in the shared `config.yml` the permissions
   * feature also writes. Declared here so the write-order derivation sees this
   * feature as one of that file's writers — it is not a settable path, since
   * the servers themselves live in `mcp.json`.
   */
  static getExtraSharedWritePaths(): SharedWritePath[] {
    return [{ relativeDirPath: this.layout.dir, relativeFilePath: ROVODEV_CONFIG_FILE_NAME }];
  }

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
    const { layout } = this;
    const targeted = rulesyncMcp.forTarget({ toolTarget: layout.toolTarget, global, logger });
    const servers = targeted.getMcpServers();

    const configPath = join(outputRoot, layout.dir, ROVODEV_CONFIG_FILE_NAME);
    const existingContent = (await readFileContentOrNull(configPath)) ?? "";
    let existingParsed: Record<string, unknown>;
    try {
      existingParsed = parseSharedConfig({
        format: "yaml",
        fileContent: existingContent,
        filePath: join(layout.dir, ROVODEV_CONFIG_FILE_NAME),
      });
    } catch (error) {
      // Skip only this file: the servers in `mcp.json` must still be written
      // even when a hand-edited `config.yml` cannot be parsed.
      logger?.warn(
        `Skipping the ${layout.productName} mcp.disabledMcpServers update: ${formatError(error)}`,
      );
      return [];
    }

    const mcpBlock = readMcpBlock(existingParsed);
    if (mcpBlock === null) {
      logger?.warn(
        `Skipping the ${layout.productName} mcp.disabledMcpServers update: the mcp block in ` +
          `${join(layout.dir, ROVODEV_CONFIG_FILE_NAME)} is not a mapping, so it is left as written, ` +
          `and mcp.mcpConfigPath is not set in it` +
          (pointerRestatesDefault({ global, layout })
            ? "."
            : `, so ${layout.productName} may not read the generated ${join(layout.dir, ROVODEV_MCP_FILE_NAME)}.`),
      );
      return [];
    }

    const existingMcp = { ...mcpBlock };
    const { names: existingDisabled, others, unreadable } = readDisabledList(existingParsed);

    // Settled first: whether an entry may be removed below depends on which
    // file Rovo reads after this run.
    const wrotePointer = await applyMcpConfigPointer({
      existingMcp,
      global,
      hasLiveServers: hasLiveServer({ servers, layout }),
      outputRoot,
      logger,
      layout,
    });
    const isGeneratedFileRead = readsGeneratedMcpFile({
      mcpBlock: existingMcp,
      global,
      outputRoot,
      layout,
    });

    let mergedDisabled: string[];
    if (layout.disablesServersByName) {
      // Only servers whose entry is actually emitted to `mcp.json` count as
      // managed here: one with an unsupported transport (`ws`) is skipped by
      // `toRovodevServer`, so its name must neither gain a stale toggle nor
      // strip a same-named user-authored entry from the existing disabled list.
      const managedNames = Object.keys(servers).filter((name) => {
        const server = servers[name] as Record<string, unknown>;
        return toRovodevServer({ name, server, productName: layout.productName }) !== null;
      });
      const disabledNames = managedNames.filter((name) => {
        const server = servers[name];
        return isRecord(server) && server.disabled === true;
      });
      // rulesync owns the toggle for the servers it manages; names it does not
      // manage keep their existing state. Because removal flips an off-switch,
      // a managed name that was disabled on disk but is enabled canonically is
      // called out.
      const managedNameSet = new Set(managedNames);
      const droppedDisabledNames = [
        ...new Set(
          existingDisabled.filter(
            (name) => managedNameSet.has(name) && !disabledNames.includes(name),
          ),
        ),
      ];
      if (!isGeneratedFileRead) {
        warnKeptDisabledEntries({ serverNames: droppedDisabledNames, layout, logger });
      } else if (droppedDisabledNames.length > 0) {
        logger?.warn(
          `${layout.productName} MCP: re-enabling ${formatQuotedWarningList(droppedDisabledNames)} — the canonical config does not mark ` +
            `${droppedDisabledNames.length === 1 ? "it" : "them"} disabled. Set "disabled": true in ` +
            `.rulesync/mcp.jsonc to keep a managed server off.`,
        );
      }
      mergedDisabled = [
        ...existingDisabled.filter((name) => !managedNameSet.has(name)),
        ...(isGeneratedFileRead ? [] : droppedDisabledNames),
        ...disabledNames,
      ].toSorted();
    } else {
      mergedDisabled = reconcileIdentifierDisabledMcpServers({
        servers,
        existingDisabled,
        isGeneratedFileRead,
        layout,
        logger,
      });
    }

    writeDisabledList({
      mcpBlock: existingMcp,
      names: mergedDisabled,
      others,
      unreadable,
      productName: layout.productName,
      logger,
    });

    // Nothing to write and nothing to clean up: do not create or touch the
    // shared config just to hold an empty block.
    if (mergedDisabled.length === 0 && !wrotePointer && existingContent.trim() === "") {
      return [];
    }

    const fileContent = applySharedConfigPatch({
      fileKey: layout.configSharedFileKey,
      feature: "mcp",
      existingContent,
      patch: { mcp: Object.keys(existingMcp).length > 0 ? existingMcp : undefined },
      filePath: join(layout.dir, ROVODEV_CONFIG_FILE_NAME),
    });

    return [
      new RovodevMcpConfigYaml({
        outputRoot,
        relativeDirPath: layout.dir,
        relativeFilePath: ROVODEV_CONFIG_FILE_NAME,
        fileContent,
        global,
      }),
    ];
  }

  toRulesyncMcp(): RulesyncMcp {
    const rawServers = isMcpServers(this.json.mcpServers) ? this.json.mcpServers : {};
    const mcpServers = Object.fromEntries(
      Object.entries(rawServers)
        // `isMcpServers` only checks the container, so a hand-written `null` or
        // scalar entry reaches here; skip it rather than destructure it.
        .filter(([, server]) => isPlainObject(server))
        .map(([name, server]) => [name, fromRovodevServer(server as Record<string, unknown>)]),
    );
    // Do not spread the full Rovodev JSON: future tool-specific top-level keys must not leak
    // into rulesync mcp.json (unlike Cursor, which intentionally preserves extra keys today).
    return this.toRulesyncMcpDefault({
      fileContent: JSON.stringify({ mcpServers }, null, 2),
    });
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
    global = false,
  }: ToolMcpForDeletionParams): RovodevMcp {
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
