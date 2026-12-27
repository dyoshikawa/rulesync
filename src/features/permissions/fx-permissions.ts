import { join } from "node:path";

import { FX_DIR, FX_SETTINGS_FILE_NAME } from "../../constants/fx-paths.js";
import type { AiFileParams, ValidationResult } from "../../types/ai-file.js";
import { isPermissionAction, type PermissionAction } from "../../types/permissions.js";
import type { OrderedKeyPaths } from "../../utils/content-equivalence.js";
import { quoteForLog } from "../../utils/control-characters.js";
import { formatError } from "../../utils/error.js";
import { readFileContentOrNull, toPosixPath } from "../../utils/file.js";
import { globsIntersect, matchesGlob } from "../../utils/glob.js";
import type { Logger } from "../../utils/logger.js";
import { lookupOwn } from "../../utils/own-lookup.js";
import { isPrototypePollutionKey } from "../../utils/prototype-pollution.js";
import { isRecord } from "../../utils/type-guards.js";
import {
  applySharedConfigPatch,
  parseSharedConfig,
  PERMISSION_MAP_ORDERED_KEYS,
  sharedConfigFileKey,
} from "../shared/shared-config-gateway.js";
import { isIntegerLikeKey, orderIntegerLikeRestrictionsLast } from "./last-match-restate.js";
import { createGlobsOverlap } from "./opencode-overlap-glob.js";
import { RulesyncPermissions } from "./rulesync-permissions.js";
import {
  ALL_TOOLS_PERMISSION_CATEGORY,
  CATCH_ALL_PATTERN,
  MCP_CATEGORY_PREFIX,
} from "./shell-command-categories.js";
import {
  collapseRulesToSingleAction,
  hasPatternSpecificRules,
  isStricterAction,
  sortRulesByActionPriority,
} from "./single-action-collapse.js";
import {
  ToolPermissions,
  type ToolPermissionsFromFileParams,
  type ToolPermissionsFromRulesyncPermissionsParams,
  type ToolPermissionsSettablePaths,
} from "./tool-permissions.js";

type Rules = Record<string, PermissionAction>;

/** The one `settings.json` key this feature owns. */
const FX_PERMISSION_KEY = "permission";

/**
 * Canonical categories written under another fx key. fx has no `write` key:
 * `edit` covers both `write_file` and `edit_file`. Web tools use their own
 * tool names.
 */
const CANONICAL_TO_FX_KEYS: Record<string, string> = {
  write: "edit",
  webfetch: "web_fetch",
  websearch: "web_search",
};

/** fx keys imported back as canonical categories; every other key is fx-only. */
const FX_TO_CANONICAL_KEYS: Record<string, string> = {
  [ALL_TOOLS_PERMISSION_CATEGORY]: ALL_TOOLS_PERMISSION_CATEGORY,
  bash: "bash",
  read: "read",
  edit: "edit",
  glob: "glob",
  grep: "grep",
  skill: "skill",
  web_fetch: "webfetch",
  web_search: "websearch",
};

/** Canonical categories fx has no documented permission key for. */
const FX_UNSUPPORTED_CATEGORIES: ReadonlySet<string> = new Set(["agent", "notebookedit"]);

/** fx keys whose rules match a workspace-relative or absolute path. */
const FX_PATH_KEYS: ReadonlySet<string> = new Set(["read", "edit", "glob", "grep"]);

const WEB_FETCH_KEY = "web_fetch";
const WEB_SEARCH_KEY = "web_search";
const DOMAIN_PREFIX = "domain:";

function hasWildcard(value: string): boolean {
  return /[*?]/.test(value);
}

/** An fx pattern as a glob of `glob.ts`, whose `[...]` classes fx reads literally. */
function toLiteralBracketGlob(pattern: string): string {
  return pattern.replaceAll("[", "[[]");
}

/** fx's wildcard: `*` matches any run of characters (`/` included), `?` one character. */
function fxWildcardMatch(pattern: string, candidate: string): boolean {
  return matchesGlob(toLiteralBracketGlob(pattern), candidate);
}

function addStricter(rules: Rules, pattern: string, action: PermissionAction): void {
  if (isPrototypePollutionKey(pattern)) return;
  const existing = Object.hasOwn(rules, pattern) ? rules[pattern] : undefined;
  if (isStricterAction({ action, existing })) {
    rules[pattern] = action;
  }
}

function mergeStricter(base: Rules, incoming: Rules): Rules {
  const merged: Rules = { ...base };
  for (const [pattern, action] of Object.entries(incoming)) addStricter(merged, pattern, action);
  return merged;
}

/**
 * A server or tool name as fx writes it in an MCP permission name: each UTF-8
 * byte other than a letter, a digit, `-` or `_` becomes `_` (`café` →
 * `caf__`). Wildcards are kept.
 */
function toFxMcpSegment(value: string): string {
  return Array.from(new TextEncoder().encode(value), (byte) => {
    const char = String.fromCharCode(byte);
    return /[A-Za-z0-9_\-*?]/.test(char) && byte < 0x80 ? char : "_";
  }).join("");
}

/**
 * fx's permission name for a canonical `mcp__<server>__<tool>` category:
 * `mcp_<server>_<tool>`, with every byte other than a letter, a digit, `-` or
 * `_` written as `_` (wildcards kept). A whole-server `mcp__<server>` becomes
 * `mcp_<server>_*`. Returns `undefined` when there is no server name.
 *
 * @see https://github.com/vercel-labs/fx/blob/v0.0.21/src/core/mcp/tool_names.zig (`permissionNameOf`)
 */
function toFxMcpKey(category: string): string | undefined {
  const remainder = category.slice(MCP_CATEGORY_PREFIX.length);
  const separator = remainder.indexOf("__");
  const server = separator === -1 ? remainder : remainder.slice(0, separator);
  const tool = separator === -1 ? "" : remainder.slice(separator + 2);
  if (server === "") return undefined;
  return `mcp_${toFxMcpSegment(server)}_${tool === "" ? "*" : toFxMcpSegment(tool)}`;
}

/**
 * The extra spellings a path restriction needs in fx. fx's `*` crosses `/`,
 * so `**` behaves as `*`, and `**\/.env` needs a `/` before
 * `.env`: a top-level `.env` would slip past a deny. Every way of dropping
 * `**\/` segments is added, so the restriction covers what the canonical
 * glob covers. Past four segments, they are all widened to `*` instead.
 */
function globstarVariants(pattern: string): string[] {
  const parts = pattern.split(/(?<=^|\/)\*\*\//);
  const count = parts.length - 1;
  if (count === 0) return [];
  if (count > 4) return [parts.join("*")];
  const variants: string[] = [];
  for (let mask = 1; mask < 1 << count; mask++) {
    let variant = parts[0]!;
    for (let index = 0; index < count; index++) {
      variant += (mask & (1 << index) ? "" : "**/") + parts[index + 1]!;
    }
    variants.push(variant);
  }
  return variants;
}

/** A path pattern as fx matches it: no leading `./`, and `~` as the home directory. */
function toFxPathPattern(pattern: string, home: string): string {
  const withoutDot = pattern.startsWith("./") && pattern.length > 2 ? pattern.slice(2) : pattern;
  if (withoutDot === "~") return home;
  if (withoutDot.startsWith("~/")) return `${home}/${withoutDot.slice(2)}`;
  return withoutDot;
}

function fromFxPathPattern(pattern: string, home: string): string {
  if (pattern === home) return "~";
  if (pattern.startsWith(`${home}/`)) return `~/${pattern.slice(home.length + 1)}`;
  return pattern;
}

type ParsedWebFetchPattern = {
  /** Lowercased host glob, without a trailing dot. */
  host: string;
  /** Whether the pattern names every URL of the host (no narrower path, port or user). */
  wholeHost: boolean;
  /** A bare pathless host, which canonically covers its subdomains too. */
  coversSubdomains: boolean;
};

/**
 * The host a canonical `webfetch` pattern names: a `domain:<host>` (Claude
 * Code's form, and fx's own), a bare host, or a URL with any scheme. fx
 * matches `web_fetch` rules against `domain:<host>` only, fetching over HTTPS
 * whatever scheme was asked for, so the scheme does not narrow the pattern.
 */
function parseWebFetchPattern(pattern: string): ParsedWebFetchPattern | undefined {
  const domainForm = pattern.startsWith(DOMAIN_PREFIX);
  let rest = domainForm ? pattern.slice(DOMAIN_PREFIX.length) : pattern;
  const withoutScheme = domainForm ? rest : rest.replace(/^[^/]*:\/\//, "").replace(/^\/\//, "");
  const hadScheme = withoutScheme !== rest;
  rest = withoutScheme;
  const authorityEnd = rest.search(/[/?#]/);
  const authority = authorityEnd === -1 ? rest : rest.slice(0, authorityEnd);
  const path = authorityEnd === -1 ? "" : rest.slice(authorityEnd);
  let host = authority;
  let decorated = false;
  const at = host.lastIndexOf("@");
  if (at !== -1) {
    host = host.slice(at + 1);
    decorated = true;
  }
  const port = /:(?:\d+|\*)$/.exec(host);
  if (port) {
    host = host.slice(0, port.index);
    decorated = true;
  }
  host = host.toLowerCase();
  if (host.endsWith(".")) host = host.slice(0, -1);
  if (!/^[a-z0-9*?._-]+$/.test(host)) return undefined;
  return {
    host,
    wholeHost: !decorated && ["", "/", "/*", "/**"].includes(path),
    coversSubdomains: !domainForm && !hadScheme && path === "",
  };
}

/** Whether `pattern` is an fx `web_fetch` allow that authorizes a host. */
function isExactFxDomainPattern(pattern: string): boolean {
  if (!pattern.startsWith(DOMAIN_PREFIX)) return false;
  const host = pattern.slice(DOMAIN_PREFIX.length);
  return /^[a-z0-9._-]+$/.test(host) && !host.endsWith(".") && !host.startsWith(".");
}

/**
 * Canonical `webfetch` rules as fx `web_fetch` rules. fx lets an allow
 * authorize only an exact `domain:<host>` (a broad allow, `*` included,
 * authorizes no host), so any other allow is skipped with a warning. A deny or
 * ask matches `*` or a `domain:` glob; one scoped to a path, a port or a user
 * is widened to its whole host, and one with no readable host to every fetch,
 * so it never stops applying.
 *
 * @see https://fx.sh/docs/configure-fx/permissions
 */
function toFxWebFetchRules({ rules, logger }: { rules: Rules; logger?: Logger }): Rules {
  const result: Rules = {};
  const skippedAllows: string[] = [];
  const widened: string[] = [];
  for (const [pattern, action] of Object.entries(rules)) {
    if (pattern === CATCH_ALL_PATTERN) {
      if (action === "allow") skippedAllows.push(pattern);
      else addStricter(result, CATCH_ALL_PATTERN, action);
      continue;
    }
    const parsed = parseWebFetchPattern(pattern);
    if (action === "allow") {
      if (parsed && parsed.wholeHost && !hasWildcard(parsed.host)) {
        addStricter(result, `${DOMAIN_PREFIX}${parsed.host}`, action);
      } else {
        skippedAllows.push(pattern);
      }
      continue;
    }
    if (!parsed) {
      widened.push(`${pattern} -> *`);
      addStricter(result, CATCH_ALL_PATTERN, action);
      continue;
    }
    if (!parsed.wholeHost) widened.push(`${pattern} -> ${DOMAIN_PREFIX}${parsed.host}`);
    addStricter(result, `${DOMAIN_PREFIX}${parsed.host}`, action);
    if (parsed.coversSubdomains && !parsed.host.startsWith("*")) {
      addStricter(result, `${DOMAIN_PREFIX}*.${parsed.host}`, action);
    }
  }
  if (skippedAllows.length > 0) {
    logger?.warn(
      `fx authorizes a web_fetch allow only for an exact host written as "domain:<host>", so these webfetch allow rules were skipped: ${skippedAllows.join(", ")}.`,
    );
  }
  if (widened.length > 0) {
    logger?.warn(
      `fx matches web_fetch rules by host only, so these webfetch deny/ask rules were widened: ${widened.join(", ")}.`,
    );
  }
  return result;
}

/**
 * The relative spellings of an absolute path restriction. fx matches a path
 * inside the workspace relative to the workspace root, so when fx runs in an
 * ancestor of the path (`~/.ssh/**` with fx started in the home directory) only
 * a relative rule (`.ssh/**`) matches. Every suffix that still names something
 * is added; a suffix of wildcards only (`**`) is not, since it would restrict
 * every path of every workspace.
 */
function relativeSuffixes(pattern: string): string[] {
  if (!pattern.startsWith("/")) return [];
  const parts = pattern.slice(1).split("/");
  return parts
    .map((_, index) => parts.slice(index).join("/"))
    .filter((suffix) => !/^[*?/]*$/.test(suffix));
}

/**
 * fx reads `[` and `{` literally, so in a restriction a `[...]` class is
 * widened to `?` (any one character) and a `{a,b}` alternation to `*`, which
 * cover every input the canonical glob names.
 */
function widenCharacterClasses(pattern: string): string {
  let widened = pattern.replace(/\[!?\^?\]?[^\]]*\]/g, "?");
  // Inner alternations first, so a nested one (`{a,{b,c}}`) is widened whole.
  while (/\{[^{}]*\}/.test(widened)) widened = widened.replace(/\{[^{}]*\}/g, "*");
  return widened;
}

/**
 * The spellings fx needs, besides `pattern` itself, for a deny or ask to cover
 * what the canonical pattern covers. `implied` ones name inputs the canonical
 * pattern names too; `widened` ones may name more (fail-closed): `**\/` segments dropped (fx's `*` crosses
 * `/`, so `**\/.env` needs a `/` before `.env`), the relative suffixes of an
 * absolute path, a trailing ` *` optional on commands (`rm *` and `rm`), and
 * `[...]` classes widened to `?` and `{a,b}` alternations to `*`. The all-tools `*` key also gets the path
 * spelling (`./` dropped, `~` expanded), since its patterns are matched
 * against paths and commands alike.
 */
function restrictionSpellings({
  key,
  pattern,
  home,
}: {
  key: string;
  pattern: string;
  home: string;
}): { implied: string[]; widened: string[] } {
  const isAllTools = key === ALL_TOOLS_PERMISSION_CATEGORY;
  const isPathKey = FX_PATH_KEYS.has(key) || isAllTools;
  const implied = new Set<string>([pattern]);
  if (isAllTools) implied.add(toFxPathPattern(pattern, home));
  if ((key === "bash" || isAllTools) && pattern.endsWith(" *") && pattern.trim() !== "*") {
    implied.add(pattern.slice(0, -2));
  }
  if (isPathKey) {
    for (const spelling of Array.from(implied)) {
      for (const variant of globstarVariants(spelling)) implied.add(variant);
    }
  }
  const widened = new Set<string>();
  if (isPathKey) {
    for (const spelling of implied) {
      for (const suffix of relativeSuffixes(spelling)) {
        widened.add(suffix);
        for (const variant of globstarVariants(suffix)) widened.add(variant);
      }
    }
  }
  for (const spelling of [...implied, ...widened]) widened.add(widenCharacterClasses(spelling));
  const keep = (spelling: string): boolean => spelling !== pattern && spelling.trim() !== "";
  return {
    implied: [...implied].filter(keep),
    widened: [...widened].filter((spelling) => keep(spelling) && !implied.has(spelling)),
  };
}

/**
 * One canonical category's rules in fx's spelling. Path keys drop a leading
 * `./` and expand `~`; a deny or ask also gets the spellings of
 * `restrictionSpellings`. An allow is written as authored, which can only
 * narrow it.
 */
function toFxRules({ key, rules, home }: { key: string; rules: Rules; home: string }): Rules {
  const result: Rules = {};
  for (const [pattern, action] of Object.entries(rules)) {
    const base = FX_PATH_KEYS.has(key) ? toFxPathPattern(pattern, home) : pattern;
    addStricter(result, base, action);
    if (action === "allow") continue;
    const { implied, widened } = restrictionSpellings({ key, pattern: base, home });
    for (const spelling of [...implied, ...widened]) addStricter(result, spelling, action);
  }
  return result;
}

/**
 * The `[permission, tool]` names of fx's built-in calls that have a permission
 * key of their own. fx matches a rule's key against both names, so a
 * hand-written `write_file` key and the `edit` key can decide the same call.
 *
 * @see https://github.com/vercel-labs/fx/blob/v0.0.21/src/core/permissions/permissions.zig (`permissionNameForTool`)
 */
const FX_BUILTIN_CALLS: ReadonlyArray<readonly [string, string]> = [
  ["bash", "run_command"],
  ["read", "read_file"],
  ["edit", "write_file"],
  ["edit", "edit_file"],
  ["glob", "glob_files"],
  ["grep", "grep_files"],
  ["skill", "skill"],
  ["skill", "install_skill"],
  ["web_fetch", "web_fetch"],
  ["web_search", "web_search"],
];

/**
 * fx's alias for an MCP tool whose plain name needs a change: up to 47 bytes of
 * `mcp_<server>_<tool>`, `_` and 16 hex digits. A rule can name a tool by its
 * alias or by its permission name, so both keys decide the same call.
 *
 * @see https://github.com/vercel-labs/fx/blob/v0.0.21/src/core/mcp/tool_names.zig (`hashedAlias`)
 */
const FX_HASHED_ALIAS_PATTERN = /^(mcp_.+)_[0-9a-f]{16}$/;
const FX_HASHED_ALIAS_START_LENGTH = 47;

/** The calls a key without wildcards decides. */
function callsOfLiteralKey(key: string): ReadonlyArray<readonly [string, string]> {
  const permissionStart = FX_HASHED_ALIAS_PATTERN.exec(key)?.[1];
  if (permissionStart !== undefined && permissionStart.length < FX_HASHED_ALIAS_START_LENGTH) {
    return [[permissionStart, key]];
  }
  const builtin = FX_BUILTIN_CALLS.filter(
    ([permission, tool]) => permission === key || tool === key,
  );
  return builtin.length > 0 ? builtin : [[key, key]];
}

function keyDecidesCall(key: string, [permission, tool]: readonly [string, string]): boolean {
  return fxWildcardMatch(key, permission) || fxWildcardMatch(key, tool);
}

/**
 * Whether key `broad` decides every call key `narrow` decides: the all-tools
 * `*` key covers every key; a key covers a key without wildcards when it
 * decides all of that key's calls (`edit` covers `write_file`, `mcp_github_*`
 * covers `mcp_github_delete_repo`); between two wildcard keys, a key with no
 * `?` covers the other when it matches the other's text with every wildcard
 * of that text inside one of its own `*`.
 */
function keyCovers(broad: string, narrow: string): boolean {
  if (broad === narrow || broad === ALL_TOOLS_PERMISSION_CATEGORY) return true;
  if (narrow === ALL_TOOLS_PERMISSION_CATEGORY) return false;
  if (!hasWildcard(narrow)) {
    return callsOfLiteralKey(narrow).every((call) => keyDecidesCall(broad, call));
  }
  return hasWildcard(broad) && !broad.includes("?") && fxWildcardMatch(broad, narrow);
}

/**
 * Whether `alias` is a hashed MCP alias that keeps only the start of the tool's
 * name, and `key` can name that tool: which name it was cut from is not known.
 * Another hashed alias is another tool's.
 */
function cutAliasOverlaps({ alias, key }: { alias: string; key: string }): boolean {
  const start = FX_HASHED_ALIAS_PATTERN.exec(alias)?.[1];
  return (
    !FX_HASHED_ALIAS_PATTERN.test(key) &&
    start !== undefined &&
    start.length >= FX_HASHED_ALIAS_START_LENGTH &&
    globsIntersect(toLiteralBracketGlob(key), `${start}*`)
  );
}

/**
 * Whether the wildcard key can match the hashed alias of the MCP tool the
 * literal key names (`mcp_f_read_*` and `mcp_f_read`): whether fx gives the
 * tool one depends on the other servers. An allow written that way only asks in
 * fx, because it does not match the tool's permission name, so all it can do is
 * turn a deny of the literal key before it into an ask. Writing the literal key
 * last prevents that (see `orderBroadBeforeNarrow`), and nothing is restated:
 * for every other tool the two keys have nothing in common.
 *
 * @see https://github.com/vercel-labs/fx/blob/v0.0.21/src/core/permissions/permissions.zig (`mcpAllowStands`)
 */
function matchesHashedAliasOf({
  wildcardKey,
  literalKey,
}: {
  wildcardKey: string;
  literalKey: string;
}): boolean {
  if (
    !hasWildcard(wildcardKey) ||
    hasWildcard(literalKey) ||
    !literalKey.startsWith("mcp_") ||
    FX_HASHED_ALIAS_PATTERN.test(literalKey)
  ) {
    return false;
  }
  const start = literalKey.slice(0, FX_HASHED_ALIAS_START_LENGTH);
  return globsIntersect(
    toLiteralBracketGlob(wildcardKey),
    `${toLiteralBracketGlob(start)}_${"[0-9a-f]".repeat(16)}`,
  );
}

/**
 * Whether two keys can both decide one call. fx matches a key against the
 * permission name and the tool name, so two wildcard keys share a built-in
 * call one matches by either name (`b*` and `run_*`), and any other call when
 * one name matches both.
 */
function keysOverlap(left: string, right: string): boolean {
  if (left === ALL_TOOLS_PERMISSION_CATEGORY || right === ALL_TOOLS_PERMISSION_CATEGORY) {
    return true;
  }
  if (
    cutAliasOverlaps({ alias: left, key: right }) ||
    cutAliasOverlaps({ alias: right, key: left })
  ) {
    return true;
  }
  const decides = (key: string) => (call: readonly [string, string]) => keyDecidesCall(key, call);
  if (hasWildcard(left) && hasWildcard(right)) {
    return (
      globsIntersect(toLiteralBracketGlob(left), toLiteralBracketGlob(right)) ||
      FX_BUILTIN_CALLS.filter(decides(left)).some(decides(right))
    );
  }
  return (
    (!hasWildcard(right) && callsOfLiteralKey(right).some(decides(left))) ||
    (!hasWildcard(left) && callsOfLiteralKey(left).some(decides(right)))
  );
}

function strictlyCovers(broad: string, narrow: string): boolean {
  return keyCovers(broad, narrow) && !keyCovers(narrow, broad);
}

/**
 * The keys with every key written before the keys it strictly covers (the
 * all-tools `*` key first), keeping the given order otherwise. fx applies the
 * last matching rule, so a narrow key written after a broad one decides its
 * own calls. A key also comes after a wildcard key that can match its tool's
 * hashed alias (see `matchesHashedAliasOf`) when that key has a looser rule and
 * no stricter one; a stricter wildcard key keeps its place, since it holds
 * there.
 */
function orderBroadBeforeNarrow(rulesByKey: ReadonlyMap<string, Rules>): string[] {
  // fx matches an MCP rule's pattern against the tool's name, not its input, so
  // the key's `*` pattern is the one that decides its calls. Which patterns of
  // the other key match that name is not looked at, so all of them count.
  const isStricterThan = (key: string, other: string): boolean => {
    const action = rulesByKey.get(key)?.[CATCH_ALL_PATTERN];
    if (action === undefined) return false;
    const others = Object.values(rulesByKey.get(other) ?? {});
    return (
      others.some((existing) => isStricterAction({ action, existing })) &&
      !others.some((existing) => isStricterAction({ action: existing, existing: action }))
    );
  };
  const comesBefore = (other: string, key: string): boolean =>
    strictlyCovers(other, key) ||
    (isStricterThan(key, other) && matchesHashedAliasOf({ wildcardKey: other, literalKey: key }));
  const remaining = [...rulesByKey.keys()];
  const ordered: string[] = [];
  while (remaining.length > 0) {
    const index = remaining.findIndex(
      (key) => !remaining.some((other) => other !== key && comesBefore(other, key)),
    );
    ordered.push(...remaining.splice(index === -1 ? 0 : index, 1));
  }
  return ordered;
}

/**
 * Whether the deny/ask rules of `source` must be restated in `target`. A key
 * written before a key it strictly covers is overridden there by the narrow
 * key's own rules, so its restrictions are restated into the narrow key; the
 * narrow key's rules are never pushed onto the broad key, which decides other
 * calls too. Keys that only partly overlap (two wildcard keys) restate each
 * other's restrictions, the fail-closed choice.
 */
function restatesInto({
  source,
  target,
  position,
}: {
  source: string;
  target: string;
  position: ReadonlyMap<string, number>;
}): boolean {
  if (source === target || !keysOverlap(source, target)) return false;
  return !(strictlyCovers(target, source) && position.get(target)! < position.get(source)!);
}

/**
 * fx flattens the `permission` object in key order and the last matching rule
 * wins, across keys too: the `*` key decides every call, and a later key's
 * allow would override an earlier key's deny on the same call. Canonically the
 * stricter rule wins whatever its key, so the keys are written broad before
 * narrow and every deny or ask of a key is restated in each key that overrides
 * it on a shared call (see `restatesInto`) when it overlaps one of that key's
 * looser rules. Each key's rules are then ordered allow, ask, deny, so the last
 * matching rule fx reads is the strictest one.
 */
function restateOverlappingRestrictions(keys: Map<string, Rules>): {
  keys: Map<string, Rules>;
  restated: string[];
} {
  const order = orderBroadBeforeNarrow(keys);
  const position = new Map(order.map((key, index) => [key, index]));
  const overlap = createGlobsOverlap();
  const restated: string[] = [];
  const result = new Map<string, Rules>();
  for (const key of order) {
    const next: Rules = { ...keys.get(key) };
    const restrictions = order
      .filter((source) => restatesInto({ source, target: key, position }))
      .flatMap((source) =>
        Object.entries(keys.get(source)!)
          .filter(([, action]) => action !== "allow")
          .map(([pattern, action]) => ({ source, pattern, action })),
      );
    // A restated catch-all ask is itself looser than a deny the other key
    // holds (`{"*": {"*": "ask", ".env": "deny"}}`), so restating runs until
    // nothing changes.
    let changed = true;
    while (changed) {
      changed = false;
      for (const { source, pattern, action } of restrictions) {
        const overlapsLooserRule = Object.entries(next).some(
          ([ownPattern, ownAction]) =>
            isStricterAction({ action, existing: ownAction }) && overlap(pattern, ownPattern),
        );
        if (!overlapsLooserRule) continue;
        const before = Object.hasOwn(next, pattern) ? next[pattern] : undefined;
        addStricter(next, pattern, action);
        if (next[pattern] !== before) {
          changed = true;
          restated.push(`${source} ${pattern} (${action}) in ${key}`);
        }
      }
    }
    result.set(key, next);
  }
  return { keys: result, restated };
}

/**
 * One canonical category as an fx key and its rules, or `undefined` when fx
 * has no key for it. MCP and `web_search` rules are matched by tool name
 * only, so they collapse to one action.
 */
function toFxEntry({
  category,
  rules,
  home,
  logger,
  collapsed,
}: {
  category: string;
  rules: Rules;
  home: string;
  logger?: Logger;
  collapsed: string[];
}): { key: string; rules: Rules } | undefined {
  if (FX_UNSUPPORTED_CATEGORIES.has(category) || isIntegerLikeKey(category)) return undefined;
  if (category.startsWith(MCP_CATEGORY_PREFIX) || category === "websearch") {
    const key = category === "websearch" ? WEB_SEARCH_KEY : toFxMcpKey(category);
    const action = collapseRulesToSingleAction({ rules });
    if (key === undefined || action === undefined) return undefined;
    if (hasPatternSpecificRules(rules)) collapsed.push(`${category} -> ${action}`);
    return { key, rules: { [CATCH_ALL_PATTERN]: action } };
  }
  const key = lookupOwn({ record: CANONICAL_TO_FX_KEYS, key: category }) ?? category;
  return {
    key,
    rules:
      key === WEB_FETCH_KEY
        ? toFxWebFetchRules({ rules, logger })
        : toFxRules({ key, rules, home }),
  };
}

/** Every canonical category as fx keys, the all-tools `*` key first. */
function toFxKeys({
  permission,
  home,
  logger,
}: {
  permission: Record<string, Rules>;
  home: string;
  logger?: Logger;
}): Map<string, Rules> {
  const keys = new Map<string, Rules>();
  const skipped: string[] = [];
  const collapsed: string[] = [];
  const categories = [...trimmedCategories(permission)].toSorted(
    ([left], [right]) =>
      Number(right === ALL_TOOLS_PERMISSION_CATEGORY) -
      Number(left === ALL_TOOLS_PERMISSION_CATEGORY),
  );
  const wholeServerKeys: string[] = [];
  for (const [category, rules] of categories) {
    const entry = toFxEntry({ category, rules, home, logger, collapsed });
    if (entry?.key.startsWith("mcp_") && entry.key.endsWith("_*")) wholeServerKeys.push(entry.key);
    if (entry === undefined) {
      skipped.push(category);
      continue;
    }
    const existing = keys.get(entry.key);
    keys.set(
      entry.key,
      existing === undefined ? entry.rules : mergeStricter(existing, entry.rules),
    );
  }
  if (skipped.length > 0) {
    logger?.warn(
      `fx has no permission key for these categories, so their rules were skipped: ${skipped.join(", ")}.`,
    );
  }
  if (collapsed.length > 0) {
    logger?.warn(
      `fx matches MCP and web_search rules by tool name only, so these categories were collapsed to one action (deny > ask > allow): ${collapsed.join(", ")}.`,
    );
  }
  if (wholeServerKeys.length > 0) {
    logger?.warn(
      `fx names MCP tools mcp_<server>_<tool>, so the whole-server key(s) ${wholeServerKeys.join(", ")} also match the tools of any server whose name starts with the same name and "_" (mcp_a_* also matches server a_b).`,
    );
  }
  return keys;
}

/**
 * The categories and patterns with surrounding whitespace removed, as fx
 * trims them when it reads the file; rules that become the same keep the
 * stricter action.
 */
function trimmedCategories(permission: Record<string, Rules>): Map<string, Rules> {
  const result = new Map<string, Rules>();
  for (const [rawCategory, rules] of Object.entries(permission)) {
    const category = rawCategory.trim();
    if (category === "") continue;
    const trimmed: Rules = { ...result.get(category) };
    for (const [pattern, action] of Object.entries(rules)) {
      if (pattern.trim() !== "") addStricter(trimmed, pattern.trim(), action);
    }
    result.set(category, trimmed);
  }
  return result;
}

/**
 * Each key's patterns ordered allow, ask, deny, with an integer-like deny or
 * ask (which a JSON object always lists first) moved to the end of its key as
 * `<pattern>*`.
 */
function orderFxKeys({
  keys,
  logger,
}: {
  keys: Map<string, Rules>;
  logger?: Logger;
}): Record<string, Rules> {
  const result: Record<string, Rules> = {};
  const reordered: string[] = [];
  const respelled: string[] = [];
  for (const [key, rules] of keys) {
    if (Object.keys(rules).length === 0) continue;
    const sorted = sortRulesByActionPriority(rules);
    if (Object.keys(sorted).join("\0") !== Object.keys(rules).join("\0")) reordered.push(key);
    const ordered = orderIntegerLikeRestrictionsLast({
      entries: Object.entries(sorted),
      respell: true,
    });
    for (const pattern of ordered.moved) respelled.push(`${key}: ${pattern}`);
    result[key] = Object.fromEntries(ordered.entries);
  }
  if (reordered.length > 0) {
    logger?.warn(
      `fx applies the last matching permission rule, so the patterns of ${reordered.join(", ")} were ordered allow, ask, deny to let the stricter rule win. An allow carve-out under a broader ask or deny no longer takes effect.`,
    );
  }
  if (respelled.length > 0) {
    logger?.warn(
      `fx reads permission patterns in object order, where an integer-like key always comes first, so the deny/ask pattern(s) ${respelled.join(", ")} were written with a trailing "*" at the end of their key instead.`,
    );
  }
  return result;
}

/**
 * The fx `permission` object for the effective canonical `permission` block.
 */
export function convertToFxPermission({
  permission,
  home,
  logger,
}: {
  permission: Record<string, Rules>;
  home: string;
  logger?: Logger;
}): Record<string, Rules> {
  const keys = toFxKeys({ permission, home, logger });
  const { keys: restatedKeys, restated } = restateOverlappingRestrictions(keys);
  if (restated.length > 0) {
    logger?.warn(
      `fx applies the last matching permission rule, across keys too, so these deny/ask rules were restated where they overlap a looser rule: ${restated.join(", ")}. This disables an allow carve-out under a broader ask or deny.`,
    );
  }
  return orderFxKeys({ keys: restatedKeys, logger });
}

/** An action as fx reads it: `allow`, `ask` or `deny`, in any letter case. */
function toFxAction(value: unknown): PermissionAction | undefined {
  if (typeof value !== "string") return undefined;
  const lowered = value.toLowerCase();
  return isPermissionAction(lowered) ? lowered : undefined;
}

/** fx rules of one key, read from the settings file; invalid entries are reported. */
function readFxRules({
  key,
  value,
  invalid,
}: {
  key: string;
  value: unknown;
  invalid: string[];
}): Rules {
  if (typeof value === "string") {
    const action = toFxAction(value);
    if (action !== undefined) return { [CATCH_ALL_PATTERN]: action };
    invalid.push(key);
    return {};
  }
  if (!isRecord(value)) {
    invalid.push(key);
    return {};
  }
  const rules: Rules = {};
  for (const [rawPattern, action] of Object.entries(value)) {
    const pattern = rawPattern.trim();
    if (pattern === "" || isPrototypePollutionKey(pattern)) continue;
    const parsed = toFxAction(action);
    if (parsed === undefined) {
      invalid.push(`${key} ${rawPattern}`);
      continue;
    }
    addStricter(rules, pattern, parsed);
  }
  return rules;
}

/**
 * Drop the extra spellings generation writes next to a deny or ask, so a round
 * trip is stable. A spelling the pattern implies canonically (`.env` beside
 * `**\/.env`) is dropped whenever it is there with the same action. A widened
 * one (a relative suffix, a `[...]` class as `?`) names more than the pattern,
 * so it is dropped only when the whole set generation writes is there: a lone
 * hand-written `.ssh/**` deny is kept rather than lost for the other tools.
 */
function withoutGeneratedSpellings({
  key,
  rules,
  home,
}: {
  key: string;
  rules: Rules;
  home: string;
}): Rules {
  const generated = new Set<string>();
  const present = (spelling: string, action: PermissionAction): boolean =>
    Object.hasOwn(rules, spelling) && rules[spelling] === action;
  for (const [pattern, action] of Object.entries(rules)) {
    if (action === "allow") continue;
    const { implied, widened } = restrictionSpellings({ key, pattern, home });
    for (const spelling of implied) if (present(spelling, action)) generated.add(spelling);
    if (widened.length > 0 && widened.every((spelling) => present(spelling, action))) {
      for (const spelling of widened) generated.add(spelling);
    }
  }
  return Object.fromEntries(Object.entries(rules).filter(([pattern]) => !generated.has(pattern)));
}

/**
 * fx `web_fetch` rules as canonical `webfetch` rules. An allow fx would not
 * honor (anything but an exact `domain:<host>`) is dropped rather than imported
 * as an allow other tools would apply. A `domain:<host>` deny or ask written
 * next to the same `domain:*.<host>` one becomes the bare `<host>`, which
 * canonically covers the host and its subdomains.
 */
function fromFxWebFetchRules({ rules, dropped }: { rules: Rules; dropped: string[] }): Rules {
  const result: Rules = {};
  for (const [pattern, action] of Object.entries(rules)) {
    if (action === "allow" && !isExactFxDomainPattern(pattern)) {
      dropped.push(pattern);
      continue;
    }
    if (action !== "allow" && pattern.startsWith(`${DOMAIN_PREFIX}*.`)) {
      const host = pattern.slice(`${DOMAIN_PREFIX}*.`.length);
      if (rules[`${DOMAIN_PREFIX}${host}`] === action && !hasWildcard(host)) continue;
    }
    if (action !== "allow" && pattern.startsWith(DOMAIN_PREFIX)) {
      const host = pattern.slice(DOMAIN_PREFIX.length);
      if (rules[`${DOMAIN_PREFIX}*.${host}`] === action && !hasWildcard(host)) {
        addStricter(result, host, action);
        continue;
      }
    }
    addStricter(result, pattern, action);
  }
  return result;
}

/** The `[key, value]` entries of an fx `permission` value (an action string applies to every tool). */
function fxPermissionEntries({
  permission,
  invalid,
}: {
  permission: unknown;
  invalid: string[];
}): Array<[string, unknown]> {
  if (typeof permission === "string") return [[ALL_TOOLS_PERMISSION_CATEGORY, permission]];
  if (isRecord(permission)) return Object.entries(permission);
  invalid.push(FX_PERMISSION_KEY);
  return [];
}

/** The rules of an fx key that names a canonical category, in the canonical spelling. */
function toCanonicalRules({
  key,
  rules,
  home,
  dropped,
}: {
  key: string;
  rules: Rules;
  home: string;
  dropped: string[];
}): Rules {
  if (key === WEB_FETCH_KEY) return fromFxWebFetchRules({ rules, dropped });
  const deduped = withoutGeneratedSpellings({ key, rules, home });
  if (!FX_PATH_KEYS.has(key) && key !== ALL_TOOLS_PERMISSION_CATEGORY) return deduped;
  const unexpanded: Rules = {};
  for (const [pattern, action] of Object.entries(deduped)) {
    addStricter(unexpanded, fromFxPathPattern(pattern, home), action);
  }
  return unexpanded;
}

/**
 * fx's all-tools allow authorizes no web_fetch host, so the canonical `*`
 * allow it becomes may let other tools fetch where fx would not.
 */
function warnAboutAllToolsAllows({ rules, logger }: { rules?: Rules; logger?: Logger }): void {
  const allows = Object.entries(rules ?? {})
    .filter(([, action]) => action === "allow")
    .map(([pattern]) => pattern);
  if (allows.length > 0) {
    logger?.warn(
      `The fx all-tools "*" allow (${allows.join(", ")}) was imported as a canonical "*" allow, which other tools may apply more widely than fx: fx authorizes no web_fetch host with it. Narrow it in the Rulesync permissions file if needed.`,
    );
  }
}

/**
 * The canonical permissions document for an fx `permission` object: fx's
 * own keys for canonical categories become those categories (`web_fetch` →
 * `webfetch`), and every other key (MCP tool names, tool-name keys such as
 * `read_file`, ...) goes to the tool-scoped `fx.permission` block as written.
 * Canonically the strictest matching rule wins, so a category read from fx's
 * last-match-wins order can only get stricter, never looser.
 */
export function convertFromFxPermission({
  permission,
  home,
  logger,
}: {
  permission: unknown;
  home: string;
  logger?: Logger;
}): { permission: Record<string, Rules>; fxPermission: Record<string, Rules> } {
  const shared: Record<string, Rules> = {};
  const fxOnly: Record<string, Rules> = {};
  if (permission === undefined) return { permission: shared, fxPermission: fxOnly };
  const invalid: string[] = [];
  const dropped: string[] = [];
  for (const [rawKey, value] of fxPermissionEntries({ permission, invalid })) {
    const key = rawKey.trim();
    if (key === "" || isPrototypePollutionKey(key)) continue;
    const rules = readFxRules({ key, value, invalid });
    const canonical = lookupOwn({ record: FX_TO_CANONICAL_KEYS, key });
    const [target, name, imported] =
      canonical === undefined
        ? [fxOnly, key, rules]
        : [shared, canonical, toCanonicalRules({ key, rules, home, dropped })];
    if (Object.keys(imported).length === 0) continue;
    target[name] = Object.hasOwn(target, name) ? mergeStricter(target[name]!, imported) : imported;
  }
  if (invalid.length > 0) {
    logger?.warn(
      `fx permission entries with an unknown shape or action were not imported: ${invalid.join(", ")}.`,
    );
  }
  if (dropped.length > 0) {
    logger?.warn(
      `fx authorizes a web_fetch allow only for an exact "domain:<host>", so these allow rules authorize nothing in fx and were not imported: ${dropped.join(", ")}.`,
    );
  }
  warnAboutAllToolsAllows({ rules: shared[ALL_TOOLS_PERMISSION_CATEGORY], logger });
  return { permission: shared, fxPermission: fxOnly };
}

/**
 * Permissions for fx (`vercel-labs/fx`).
 *
 * fx reads persistent permission rules from the `permission` object of the
 * user settings file `~/.fx/settings.json`, globally or per workspace under
 * `workspaces["<abs path>"]`; a project `.fx.json` cannot define them, so the
 * feature is global-only. Rulesync owns only the top-level `permission` key:
 * `workspaces` (whose `permission` replaces the global rules in that folder),
 * `providers`, `permission_mode` and every other setting are kept.
 *
 * A key names a tool (`bash`, `read`, `edit` for `write_file`/`edit_file`,
 * `glob`, `grep`, `skill`, `web_fetch`, an MCP tool `mcp_<server>_<tool>`, or
 * `*` for every tool) and maps to an action or to `pattern → action` rules.
 * fx applies the last matching rule, so the canonical `deny > ask > allow`
 * order is kept by the ordering described in {@link convertToFxPermission}.
 *
 * fx refuses to let other users write `~/.fx`, so the file is written with
 * mode 0600, as fx itself does.
 *
 * @see https://fx.sh/docs/configure-fx/permissions
 * @see https://fx.sh/docs/configure-fx/configuration
 * @see https://github.com/vercel-labs/fx/blob/v0.0.21/src/core/config/config_runtime.zig (`parsePermissionConfig`)
 * @see https://github.com/vercel-labs/fx/blob/v0.0.21/src/core/permissions/permissions.zig (`evaluateRulesetForTool`)
 */
export class FxPermissions extends ToolPermissions {
  constructor(params: AiFileParams) {
    super({ ...params, fileContent: params.fileContent ?? "{}" });
  }

  static getSettablePaths(_options: { global?: boolean } = {}): ToolPermissionsSettablePaths {
    // Global-only: the processor supplies the home directory as outputRoot.
    return { relativeDirPath: FX_DIR, relativeFilePath: FX_SETTINGS_FILE_NAME };
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
  }: ToolPermissionsFromFileParams): Promise<FxPermissions> {
    const paths = FxPermissions.getSettablePaths();
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    return new FxPermissions({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent: (await readFileContentOrNull(filePath)) ?? "{}",
      validate,
    });
  }

  static async fromRulesyncPermissions({
    outputRoot = process.cwd(),
    rulesyncPermissions,
    logger,
  }: ToolPermissionsFromRulesyncPermissionsParams): Promise<FxPermissions> {
    const paths = FxPermissions.getSettablePaths();
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    // Read without initializing so generation stays side-effect-free under
    // `--dry-run`/`--check`; the write happens later in `writeAiFiles`.
    const existingContent = (await readFileContentOrNull(filePath)) ?? "";
    warnAboutWorkspacePermissions({ existingContent, filePath, logger });

    const permission = convertToFxPermission({
      permission: rulesyncPermissions.getJson().permission ?? {},
      home: toPosixPath(outputRoot),
      logger,
    });
    warnAboutWorkspacesInRestrictedFolders({ existingContent, permission, logger });

    return new FxPermissions({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent: applySharedConfigPatch({
        fileKey: sharedConfigFileKey(paths),
        feature: "permissions",
        existingContent,
        // fx reads no `permission` key the same as an empty one, so an empty
        // result retracts the key instead of leaving `{}` behind.
        patch: {
          [FX_PERMISSION_KEY]: Object.keys(permission).length > 0 ? permission : undefined,
        },
        filePath,
        logger,
      }),
      validate: true,
    });
  }

  toRulesyncPermissions({ logger }: { logger?: Logger } = {}): RulesyncPermissions {
    const settings = this.parseSettings();
    const { permission, fxPermission } = convertFromFxPermission({
      permission: Object.hasOwn(settings, FX_PERMISSION_KEY)
        ? settings[FX_PERMISSION_KEY]
        : undefined,
      home: toPosixPath(this.getOutputRoot()),
      logger,
    });
    const config: Record<string, unknown> = { permission };
    if (Object.keys(fxPermission).length > 0) {
      config.fx = { permission: fxPermission };
    }
    return this.toRulesyncPermissionsDefault({ fileContent: JSON.stringify(config, null, 2) });
  }

  validate(): ValidationResult {
    try {
      const settings = this.parseSettings();
      const permission = settings[FX_PERMISSION_KEY];
      if (permission !== undefined && typeof permission !== "string" && !isRecord(permission)) {
        return {
          success: false,
          error: new Error(`fx "${FX_PERMISSION_KEY}" must be an action string or an object`),
        };
      }
      return { success: true, error: null };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error : new Error(String(error)) };
    }
  }

  /**
   * fx flattens `permission` in key order and applies the last matching rule,
   * so a file holding the generated rules in another order is not up to date.
   */
  override getOrderedKeyPaths(): OrderedKeyPaths {
    return PERMISSION_MAP_ORDERED_KEYS.map((key) => [key]);
  }

  /** fx keeps `~/.fx` private to its owner; the settings file is written 0600 as fx does. */
  override getFileMode(): number | undefined {
    return 0o600;
  }

  override enforcesFileMode(): boolean {
    return true;
  }

  private parseSettings(): Record<string, unknown> {
    try {
      return parseSharedConfig({
        format: "json",
        fileContent: this.getFileContent(),
        invalidRootPolicy: "error",
      });
    } catch (error) {
      throw new Error(
        `Failed to parse fx settings in ${join(this.getRelativeDirPath(), this.getRelativeFilePath())}: ${formatError(error)}`,
        { cause: error },
      );
    }
  }
}

/** The `workspaces` entries of the settings file, keyed by the workspace's absolute path. */
function readWorkspaceEntries(existingContent: string): Array<[string, unknown]> {
  if (existingContent.trim() === "") return [];
  try {
    const { workspaces } = parseSharedConfig({ format: "json", fileContent: existingContent });
    return isRecord(workspaces) ? Object.entries(workspaces) : [];
  } catch {
    // The write itself reports an unparseable file.
    return [];
  }
}

/**
 * fx matches a path inside the workspace relative to its root, so a deny or
 * ask on a folder (`~/.config/**`) does not reach the files of a workspace
 * inside that folder (`~/.config/editor`). fx knows its workspaces only by
 * running in them, so only those the settings file already lists are checked.
 */
function warnAboutWorkspacesInRestrictedFolders({
  existingContent,
  permission,
  logger,
}: {
  existingContent: string;
  permission: Record<string, Rules>;
  logger?: Logger;
}): void {
  const allToolsCatchAll = permission[ALL_TOOLS_PERMISSION_CATEGORY]?.[CATCH_ALL_PATTERN];
  const restrictions = Object.entries(permission).flatMap(([key, rules]) =>
    FX_PATH_KEYS.has(key) || key === ALL_TOOLS_PERMISSION_CATEGORY
      ? Object.entries(rules)
          .filter(
            ([pattern, action]) =>
              action !== "allow" &&
              pattern.startsWith("/") &&
              // A catch-all as strict, of the key or of the `*` key (restated
              // where the key is looser), reaches the workspace's files already.
              isStricterAction({ action, existing: rules[CATCH_ALL_PATTERN] }) &&
              isStricterAction({ action, existing: allToolsCatchAll }),
          )
          .map(([pattern, action]) => ({ key, pattern, action }))
      : [],
  );
  for (const [workspace, entry] of readWorkspaceEntries(existingContent)) {
    // Its own rules replace these ones; `warnAboutWorkspacePermissions` says so.
    if (isRecord(entry) && Object.hasOwn(entry, FX_PERMISSION_KEY)) continue;
    // A file name no pattern spells out: only a rule on the folder matches it.
    const anyFile = `${workspace.replace(/\/+$/, "")}/\u0000`;
    const missed = restrictions.filter(({ pattern }) => fxWildcardMatch(pattern, anyFile));
    if (missed.length > 0) {
      logger?.warn(
        `The fx workspace ${quoteForLog(workspace)} is inside a folder these rules restrict, but fx matches the files of a workspace relative to it, so they do not apply there: ${missed.map(({ key, pattern, action }) => `${key} ${quoteForLog(pattern)} (${action})`).join(", ")}. Give that workspace its own "permission" in fx if it needs them.`,
      );
    }
  }
}

/**
 * A workspace entry with its own `permission` object replaces the global rules
 * in that folder, so the rules Rulesync writes do not apply there.
 */
function warnAboutWorkspacePermissions({
  existingContent,
  filePath,
  logger,
}: {
  existingContent: string;
  filePath: string;
  logger?: Logger;
}): void {
  const shadowed = readWorkspaceEntries(existingContent)
    .filter(([, entry]) => isRecord(entry) && Object.hasOwn(entry, FX_PERMISSION_KEY))
    .map(([workspace]) => workspace);
  if (shadowed.length > 0) {
    logger?.warn(
      `${filePath} sets its own "permission" for ${shadowed.length} workspace(s) (${shadowed.join(", ")}), which replaces the global fx permission rules Rulesync writes in those folders.`,
    );
  }
}
