import type { PermissionAction } from "../../types/permissions.js";
import type { Logger } from "../../utils/logger.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";
import { allToolsCatchAllRestriction, collectAllToolsRestrictions } from "./all-tools-key-order.js";
import {
  isHostShapedPattern,
  opencodeWildcardCovers,
  type OpencodeFamilyPermissionValue as PermissionValue,
} from "./opencode-family-action-only.js";
import { ALL_TOOLS_PERMISSION_CATEGORY, CATCH_ALL_PATTERN } from "./shell-command-categories.js";
import { isStricterAction, sortRulesByActionPriority } from "./single-action-collapse.js";

/*
 * OpenCode 2.x matches a `webfetch` rule against the whole URL as the model
 * wrote it, so a pattern that names a host (`evil.com`), which Rulesync reads
 * as every URL on that host, matches nothing there. A `deny` or `ask` on one
 * is therefore written as globs over the URL.
 *
 * @see https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/tool/plugin/webfetch.ts
 * @see https://github.com/anomalyco/opencode/blob/v2.6.7/packages/core/src/util/wildcard.ts
 */

const WEBFETCH_KEY = "webfetch";

/** Paths that stand for the whole host. */
const WHOLE_HOST_PATHS: ReadonlySet<string> = new Set(["", "/", "/*", "/**"]);

const PORT_SUFFIX = /:[\d*?]+$/;

/** The `domain:<host>` spelling Claude Code uses for a host. */
const DOMAIN_PREFIX = /^domain:/i;

function toHostPattern(pattern: string): string | undefined {
  const bare = pattern.replace(DOMAIN_PREFIX, "").replaceAll("\\", "/");
  return isHostShapedPattern(bare) ? bare.replace(/^\/\//, "") : undefined;
}

/** The globs of one site: with and without a path and, unless it names one, with a port. */
function siteGlobs(authority: string): string[] {
  return [
    `*://${authority}`,
    `*://${authority}/*`,
    ...(PORT_SUFFIX.test(authority) ? [] : [`*://${authority}:*`]),
  ];
}

/** Whether a bare `authority` covers its subdomains: a domain name, not an address or a glob. */
function hasSubdomains(authority: string): boolean {
  return (
    !/^[*[]/.test(authority) &&
    !PORT_SUFFIX.test(authority) &&
    !/^[\d.]+$/.test(authority) &&
    authority !== "localhost"
  );
}

/**
 * The URL globs for a host-shaped `pattern`, or the pattern itself when it is
 * not one: the site with and without a path, as OpenCode's own "Allow always"
 * saves it, and with a port, on any scheme. A bare host covers its subdomains,
 * as for the other targets. OpenCode compares the URL as the model wrote it,
 * so one with the query right after the host (`https://evil.com?x`) or the
 * host in capitals does not match, as for any URL rule there; a glob has no
 * way to name a literal `?` without also reaching `evil.company`.
 */
export function toOpencodeUrlGlobs(pattern: string): string[] {
  const host = toHostPattern(pattern);
  if (host === undefined) return [pattern];
  const slash = host.indexOf("/");
  const authority = (slash === -1 ? host : host.slice(0, slash)).toLowerCase();
  const path = slash === -1 ? "" : host.slice(slash);
  if (!WHOLE_HOST_PATHS.has(path)) {
    return [
      `*://${authority}${path}`,
      ...(PORT_SUFFIX.test(authority) ? [] : [`*://${authority}:*${path}`]),
    ];
  }
  return [
    authority,
    ...(path === "" && hasSubdomains(authority) ? [`*.${authority}`] : []),
  ].flatMap(siteGlobs);
}

/**
 * Imported `webfetch` rules with the globs {@link toOpencodeUrlGlobs} writes
 * for a denied host read back as that host, which the other targets
 * understand. The host takes the place of the last of its globs. An `ask` is
 * left as globs: generate does not write one for a host everywhere (see
 * {@link withOpencodeUrlRules}).
 */
export function fromOpencodeUrlGlobs<T extends string>(
  rules: Record<string, T>,
): Record<string, T> {
  const hosts = new Map<string, { last: string; action: T }>();
  const folded = new Set<string>();
  const isSite = (authority: string, action: T): boolean =>
    siteGlobs(authority).every((glob) => Object.hasOwn(rules, glob) && rules[glob] === action);
  const patterns = Object.keys(rules);
  for (const [pattern, action] of Object.entries(rules)) {
    const authority = /^\*:\/\/([^/]+)$/.exec(pattern)?.[1];
    if (authority === undefined || action !== "deny" || !isSite(authority, action)) continue;
    const parent = authority.startsWith("*.") ? authority.slice(2) : undefined;
    // Read together with the domain it belongs to.
    if (parent !== undefined && hasSubdomains(parent) && isSite(parent, action)) continue;
    const covers = hasSubdomains(authority);
    const withSubdomains = covers && isSite(`*.${authority}`, action);
    const globs = [authority, ...(withSubdomains ? [`*.${authority}`] : [])].flatMap(siteGlobs);
    const host = covers && !withSubdomains ? `${authority}/*` : authority;
    if (Object.hasOwn(rules, host)) continue;
    for (const glob of globs) folded.add(glob);
    hosts.set(host, { last: patterns.findLast((other) => globs.includes(other))!, action });
  }
  return Object.fromEntries(
    Object.entries(rules).flatMap(([pattern, action]): Array<[string, T]> => [
      ...(folded.has(pattern) ? [] : [[pattern, action] as [string, T]]),
      ...[...hosts]
        .filter(([, { last }]) => last === pattern)
        .map(([host, { action: hostAction }]): [string, T] => [host, hostAction]),
    ]),
  );
}

/**
 * The patterns a restriction of another key is restated under in `key`. An ask
 * keeps its spelling when the `*` key's catch-all (`allTools`) is a deny, which
 * it would loosen for the URLs that only fall through to it.
 */
export function opencodeV2RestatedPatterns(
  allTools: PermissionValue | undefined,
): (params: { key: string; pattern: string; action: PermissionAction }) => string[] {
  const deniesAll = allToolsCatchAllRestriction(allTools) === "deny";
  return ({ key, pattern, action }) =>
    key === WEBFETCH_KEY && !(deniesAll && action === "ask")
      ? toOpencodeUrlGlobs(pattern)
      : [pattern];
}

function addStricter(
  rules: Record<string, PermissionAction>,
  pattern: string,
  action: PermissionAction,
): void {
  const existing = Object.hasOwn(rules, pattern) ? rules[pattern] : undefined;
  if (isStricterAction({ action, existing })) rules[pattern] = action;
}

/**
 * The host rules of the wildcard keys that apply to `webfetch` too, for the
 * URLs the config's own `webfetch` rules leave out. Only those stricter than
 * the `*` key's catch-all, which decides those URLs: an `ask` after a
 * catch-all `deny` would loosen it.
 */
function hostRulesOfWildcardKeys({
  shared,
  override,
}: {
  shared: Record<string, Record<string, PermissionAction>>;
  override: Record<string, PermissionValue>;
}): Record<string, PermissionAction> {
  const own = (map: Record<string, PermissionValue>, key: string): PermissionValue | undefined =>
    Object.hasOwn(map, key) ? map[key] : undefined;
  const sharedAllTools = own(shared, ALL_TOOLS_PERMISSION_CATEGORY);
  const overrideAllTools = own(override, ALL_TOOLS_PERMISSION_CATEGORY);
  const catchAll = allToolsCatchAllRestriction(overrideAllTools ?? sharedAllTools);
  const otherWildcards = Object.entries({ ...shared, ...override })
    .filter(([key]) => key !== ALL_TOOLS_PERMISSION_CATEGORY && /[*?]/.test(key))
    .filter(([key]) =>
      opencodeWildcardCovers({ broad: key, narrow: WEBFETCH_KEY, ignoreCase: true }),
    );
  const restrictions = [
    ...collectAllToolsRestrictions({ shared: sharedAllTools, override: overrideAllTools }),
    ...otherWildcards.flatMap(([, value]) =>
      collectAllToolsRestrictions({ shared: undefined, override: value }).filter(
        ([, action]) => action === "deny",
      ),
    ),
  ];
  const rules: Record<string, PermissionAction> = {};
  for (const [pattern, action] of restrictions) {
    if (toHostPattern(pattern) === undefined) continue;
    // Another wildcard key can lift the catch-all for some of the URLs.
    const needed =
      isStricterAction({ action, existing: catchAll ?? "allow" }) ||
      (action === "deny" && otherWildcards.length > 0);
    if (!needed) continue;
    for (const glob of toOpencodeUrlGlobs(pattern)) addStricter(rules, glob, action);
  }
  return sortRulesByActionPriority(rules);
}

/**
 * The shared `webfetch` rules with their host-shaped `deny` and `ask` patterns
 * written as URL globs, beside the `inherited` rules. A deny keeps its place.
 * An ask goes first, where no rule it could loosen comes before it
 * (`orderLastMatchPermission` moves it after the looser rules it overlaps, and
 * the denies after it), and stays as it is, in `inert`, when `asksApply` is
 * not set. So does a host-shaped `allow`, which would start to let requests
 * through.
 */
function toUrlRules({
  own,
  inherited,
  asksApply,
}: {
  own: Record<string, PermissionAction>;
  inherited: Record<string, PermissionAction>;
  asksApply: boolean;
}): { rules: Record<string, PermissionAction>; inert: string[] } {
  const asks: Record<string, PermissionAction> = {};
  const rules: Record<string, PermissionAction> = {};
  const inert: string[] = [];
  for (const [pattern, action] of Object.entries(own)) {
    if (toHostPattern(pattern) === undefined) {
      addStricter(rules, pattern, action);
    } else if (action === "deny" || (action === "ask" && asksApply)) {
      for (const glob of toOpencodeUrlGlobs(pattern)) {
        addStricter(action === "deny" ? rules : asks, glob, action);
      }
    } else {
      inert.push(pattern);
      addStricter(rules, pattern, action);
    }
  }
  for (const [pattern, action] of Object.entries(inherited)) {
    addStricter(action === "deny" ? rules : asks, pattern, action);
  }
  const merged = { ...asks };
  for (const [pattern, action] of Object.entries(rules)) addStricter(merged, pattern, action);
  return { rules: merged, inert };
}

/**
 * The two blocks with the host rules that apply to `webfetch` written as URL
 * globs (see {@link toOpencodeUrlGlobs}): those of its own shared rules, and
 * those of the `*` key and other wildcard keys, which name URLs its rules leave
 * out unless it has a catch-all (`orderLastMatchPermission` restates the ones
 * its looser rules overlap). The rules of `<target>.permission.webfetch` keep
 * their authored order: a deny is written as globs in its place, and the
 * inherited denies go last. Patterns that still name a host match no URL and
 * are named in a warning.
 */
export function withOpencodeUrlRules({
  shared,
  override,
  toolTarget,
  logger,
}: {
  shared: Record<string, Record<string, PermissionAction>>;
  override: Record<string, PermissionValue>;
  toolTarget: string;
  logger?: Logger | undefined;
}): {
  sharedPermission: Record<string, Record<string, PermissionAction>>;
  overridePermission: Record<string, PermissionValue>;
} {
  const own = Object.hasOwn(shared, WEBFETCH_KEY) ? shared[WEBFETCH_KEY]! : {};
  const authored = Object.hasOwn(override, WEBFETCH_KEY) ? override[WEBFETCH_KEY]! : undefined;
  const value = authored ?? own;
  const hasCatchAll = typeof value === "string" || Object.hasOwn(value, CATCH_ALL_PATTERN);
  const inherited = hasCatchAll ? {} : hostRulesOfWildcardKeys({ shared, override });
  let sharedPermission = shared;
  let overridePermission = override;
  const inert: string[] = [];
  if (authored === undefined) {
    const allTools = Object.hasOwn(override, ALL_TOOLS_PERMISSION_CATEGORY)
      ? override[ALL_TOOLS_PERMISSION_CATEGORY]
      : shared[ALL_TOOLS_PERMISSION_CATEGORY];
    const written = toUrlRules({
      own,
      inherited,
      asksApply: hasCatchAll || allToolsCatchAllRestriction(allTools) !== "deny",
    });
    inert.push(...written.inert);
    if (Object.keys(written.rules).length > 0) {
      sharedPermission = { ...shared, [WEBFETCH_KEY]: written.rules };
    }
  } else if (typeof authored !== "string") {
    const rules: Record<string, PermissionAction> = {};
    for (const [pattern, action] of Object.entries(authored)) {
      if (action !== "deny" && toHostPattern(pattern) !== undefined) inert.push(pattern);
      const written = action === "deny" ? toOpencodeUrlGlobs(pattern) : [pattern];
      for (const glob of written) addStricter(rules, glob, action);
    }
    const denies = Object.entries(inherited).filter(([, action]) => action === "deny");
    for (const [pattern] of denies) delete rules[pattern];
    overridePermission = {
      ...override,
      [WEBFETCH_KEY]: { ...rules, ...Object.fromEntries(denies) },
    };
  }
  if (inert.length > 0) {
    logger?.warn(
      `OpenCode 2.x matches webfetch permissions against the whole URL, so the ${toolTarget} webfetch pattern(s) ${inert.map((pattern) => quoteValueForWarning(pattern)).join(", ")} name a host but match no URL. Write the URL instead, such as "https://<host>/*".`,
    );
  }
  return { sharedPermission, overridePermission };
}
