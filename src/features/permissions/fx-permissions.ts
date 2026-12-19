import { join } from "node:path";

import { FX_DIR, FX_SETTINGS_FILE_NAME } from "../../constants/fx-paths.js";
import type { AiFileParams, ValidationResult } from "../../types/ai-file.js";
import { isPermissionAction, type PermissionAction } from "../../types/permissions.js";
import { formatError } from "../../utils/error.js";
import { readFileContentOrNull, toPosixPath } from "../../utils/file.js";
import type { Logger } from "../../utils/logger.js";
import { lookupOwn } from "../../utils/own-lookup.js";
import { isPrototypePollutionKey } from "../../utils/prototype-pollution.js";
import { isRecord } from "../../utils/type-guards.js";
import {
  applySharedConfigPatch,
  parseSharedConfig,
  sharedConfigFileKey,
} from "../shared/shared-config-gateway.js";
import { orderIntegerLikeRestrictionsLast } from "./last-match-restate.js";
import { RulesyncPermissions } from "./rulesync-permissions.js";
import {
  ALL_TOOLS_PERMISSION_CATEGORY,
  CATCH_ALL_PATTERN,
  createShadowingRestrictionsTest,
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

/**
 * The tool names each fx permission key covers. fx matches a rule's key
 * against both the permission name and the tool name, so a hand-written
 * `write_file` key and the `edit` key can decide the same call.
 *
 * @see https://github.com/vercel-labs/fx/blob/v0.0.21/src/core/permissions/permissions.zig (`permissionNameForTool`)
 */
const FX_KEY_TOOL_NAMES: Record<string, readonly string[]> = {
  bash: ["run_command"],
  read: ["read_file"],
  edit: ["write_file", "edit_file"],
  glob: ["glob_files"],
  grep: ["grep_files"],
  skill: ["install_skill"],
};

const WEB_FETCH_KEY = "web_fetch";
const WEB_SEARCH_KEY = "web_search";
const DOMAIN_PREFIX = "domain:";

function hasWildcard(value: string): boolean {
  return /[*?]/.test(value);
}

/** fx's wildcard: `*` matches any run of characters (`/` included), `?` one character. */
function fxWildcardMatch(pattern: string, candidate: string): boolean {
  const source = pattern
    .split("")
    .map((char) =>
      char === "*" ? ".*" : char === "?" ? "." : char.replace(/[\\^$.|+()[\]{}]/g, "\\$&"),
    )
    .join("");
  return new RegExp(`^${source}$`, "s").test(candidate);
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

/** An array-index-like key, which a JSON object always lists first. */
function isIntegerLikeKey(key: string): boolean {
  return /^(?:0|[1-9][0-9]*)$/.test(key) && Number(key) < 2 ** 32 - 1;
}

/** A server or tool name as fx writes it in an MCP permission name. */
function toFxMcpSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9_\-*?]/g, "_");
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
 * One canonical category's rules in fx's spelling. Path keys drop a leading
 * `./` and expand `~`; a deny or ask also gets the spellings fx needs to cover
 * what the canonical pattern covers (`**\/` segments dropped, a trailing ` *`
 * optional on commands). The all-tools `*` key gets those as extra spellings
 * only, since its patterns are also matched against commands.
 */
function toFxRules({ key, rules, home }: { key: string; rules: Rules; home: string }): Rules {
  const result: Rules = {};
  const isPathKey = FX_PATH_KEYS.has(key);
  const isAllTools = key === ALL_TOOLS_PERMISSION_CATEGORY;
  for (const [pattern, action] of Object.entries(rules)) {
    const spellings = new Set<string>();
    if (isPathKey) {
      spellings.add(toFxPathPattern(pattern, home));
    } else {
      spellings.add(pattern);
      if (isAllTools && action !== "allow") spellings.add(toFxPathPattern(pattern, home));
    }
    if (action !== "allow") {
      if (isPathKey || isAllTools) {
        for (const spelling of Array.from(spellings)) {
          for (const variant of globstarVariants(spelling)) spellings.add(variant);
        }
      }
      if ((key === "bash" || isAllTools) && pattern.endsWith(" *") && pattern.trim() !== "*") {
        spellings.add(pattern.slice(0, -2));
      }
    }
    for (const spelling of spellings) {
      if (spelling.trim() !== "") addStricter(result, spelling, action);
    }
  }
  return result;
}

/** The names a key can match a call by: itself and the tool names it covers. */
function namesOfKey(key: string): string[] {
  return [key, ...(lookupOwn({ record: FX_KEY_TOOL_NAMES, key }) ?? [])];
}

/**
 * Whether two fx keys can both decide one call. The all-tools `*` key decides
 * every call; a wildcard key decides the calls whose names it matches; two
 * wildcard keys are assumed to overlap.
 */
function keysMayOverlap(left: string, right: string): boolean {
  if (left === ALL_TOOLS_PERMISSION_CATEGORY || right === ALL_TOOLS_PERMISSION_CATEGORY) {
    return true;
  }
  if (hasWildcard(left) && hasWildcard(right)) return true;
  return (
    namesOfKey(right).some((name) => fxWildcardMatch(left, name)) ||
    namesOfKey(left).some((name) => fxWildcardMatch(right, name))
  );
}

function createPatternsOverlap(): (restriction: string, other: string) => boolean {
  const tests = new Map<string, (pattern: string) => string[]>();
  return (restriction, other) => {
    if (restriction === other || restriction === CATCH_ALL_PATTERN) return true;
    let test = tests.get(restriction);
    if (test === undefined) {
      test = createShadowingRestrictionsTest([
        { pattern: restriction, fromAllToolsCategory: true },
      ]);
      tests.set(restriction, test);
    }
    return test(other).length > 0;
  };
}

/**
 * fx flattens the `permission` object in key order and the last matching rule
 * wins, across keys too: the `*` key decides every call, and a later key's
 * allow would override an earlier key's deny on the same call. Canonically the
 * stricter rule wins whatever its key, so every deny or ask of a key that can
 * decide the same calls as another key is restated in that other key when it
 * overlaps one of its looser rules. Each key's rules are then ordered allow,
 * ask, deny, so the last matching rule fx reads is the strictest one.
 */
function restateOverlappingRestrictions(keys: Map<string, Rules>): {
  keys: Map<string, Rules>;
  restated: string[];
} {
  const overlap = createPatternsOverlap();
  const restated: string[] = [];
  const result = new Map<string, Rules>();
  for (const [key, rules] of keys) {
    const next: Rules = { ...rules };
    if (key !== ALL_TOOLS_PERMISSION_CATEGORY) {
      const restrictions = [...keys]
        .filter(([otherKey]) => otherKey !== key && keysMayOverlap(otherKey, key))
        .flatMap(([otherKey, otherRules]) =>
          Object.entries(otherRules)
            .filter(([, action]) => action !== "allow")
            .map(([pattern, action]) => ({ otherKey, pattern, action })),
        );
      // A restated catch-all ask is itself looser than a deny the other key
      // holds (`{"*": {"*": "ask", ".env": "deny"}}`), so restating runs until
      // nothing changes.
      let changed = true;
      while (changed) {
        changed = false;
        for (const { otherKey, pattern, action } of restrictions) {
          const overlapsLooserRule = Object.entries(next).some(
            ([ownPattern, ownAction]) =>
              isStricterAction({ action, existing: ownAction }) && overlap(pattern, ownPattern),
          );
          if (!overlapsLooserRule) continue;
          const before = Object.hasOwn(next, pattern) ? next[pattern] : undefined;
          addStricter(next, pattern, action);
          if (next[pattern] !== before) {
            changed = true;
            restated.push(`${otherKey} ${pattern} (${action}) in ${key}`);
          }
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
  const categories = Object.entries(permission).toSorted(
    ([left], [right]) =>
      Number(right === ALL_TOOLS_PERMISSION_CATEGORY) -
      Number(left === ALL_TOOLS_PERMISSION_CATEGORY),
  );
  for (const [category, rules] of categories) {
    const entry = toFxEntry({ category, rules, home, logger, collapsed });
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
  return keys;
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
    if (isPermissionAction(value)) return { [CATCH_ALL_PATTERN]: value };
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
    if (!isPermissionAction(action)) {
      invalid.push(`${key} ${rawPattern}`);
      continue;
    }
    addStricter(rules, pattern, action);
  }
  return rules;
}

/** Drop the extra spellings `toFxRules` writes next to a pattern, so a round trip is stable. */
function withoutGeneratedSpellings({ key, rules }: { key: string; rules: Rules }): Rules {
  const isPathKey = FX_PATH_KEYS.has(key) || key === ALL_TOOLS_PERMISSION_CATEGORY;
  const isCommandKey = key === "bash" || key === ALL_TOOLS_PERMISSION_CATEGORY;
  const generated = new Set<string>();
  for (const [pattern, action] of Object.entries(rules)) {
    if (action === "allow") continue;
    const spellings: string[] = [];
    if (isPathKey) spellings.push(...globstarVariants(pattern));
    if (isCommandKey && pattern.endsWith(" *") && pattern.trim() !== "*") {
      spellings.push(pattern.slice(0, -2));
    }
    if (key === ALL_TOOLS_PERMISSION_CATEGORY && pattern.startsWith("./") && pattern.length > 2) {
      spellings.push(pattern.slice(2));
    }
    for (const spelling of spellings) {
      if (spelling !== pattern && rules[spelling] === action) generated.add(spelling);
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
  if (!FX_PATH_KEYS.has(key) && key !== ALL_TOOLS_PERMISSION_CATEGORY) {
    return withoutGeneratedSpellings({ key, rules });
  }
  const unexpanded: Rules = {};
  for (const [pattern, action] of Object.entries(rules)) {
    addStricter(unexpanded, fromFxPathPattern(pattern, home), action);
  }
  return withoutGeneratedSpellings({ key, rules: unexpanded });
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
  if (!logger || existingContent.trim() === "") return;
  let workspaces: unknown;
  try {
    workspaces = parseSharedConfig({ format: "json", fileContent: existingContent }).workspaces;
  } catch {
    // The write itself reports an unparseable file.
    return;
  }
  if (!isRecord(workspaces)) return;
  const shadowed = Object.entries(workspaces)
    .filter(([, entry]) => isRecord(entry) && Object.hasOwn(entry, FX_PERMISSION_KEY))
    .map(([workspace]) => workspace);
  if (shadowed.length > 0) {
    logger.warn(
      `${filePath} sets its own "permission" for ${shadowed.length} workspace(s) (${shadowed.join(", ")}), which replaces the global fx permission rules Rulesync writes in those folders.`,
    );
  }
}
