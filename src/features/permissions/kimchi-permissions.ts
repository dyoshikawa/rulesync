import { join } from "node:path";

import { KIMCHI_PERMISSIONS_FILE_NAME } from "../../constants/kimchi-paths.js";
import type { AiFileParams } from "../../types/ai-file.js";
import type { PermissionAction, PermissionsConfig } from "../../types/permissions.js";
import { uniq } from "../../utils/array.js";
import { readFileContentOrNull } from "../../utils/file.js";
import {
  getKimchiRelativeDirPath,
  getKimchiRulesyncOutputRoot,
  getKimchiSharedFileKey,
} from "../../utils/kimchi.js";
import { type Logger, warnWithFallback } from "../../utils/logger.js";
import { getOrCreateOwn, invertRecord, lookupOwn } from "../../utils/own-lookup.js";
import { isPrototypePollutionKey } from "../../utils/prototype-pollution.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";
import { toStringArray } from "../../utils/type-guards.js";
import { applySharedConfigPatch, parseSharedConfigFile } from "../shared/shared-config-gateway.js";
import { skipsReservedPermissionName } from "./reserved-permission-name.js";
import { RulesyncPermissions } from "./rulesync-permissions.js";
import {
  honorAllToolsRestrictions,
  restatesAsCategoryRule,
  withholdAllowsShadowedByAsks,
} from "./shadowed-allows.js";
import {
  ALL_TOOLS_PERMISSION_CATEGORY,
  CATCH_ALL_PATTERN,
  createShadowingRestrictionsTest,
  MCP_CATEGORY_PREFIX,
  SHELL_PERMISSION_CATEGORY,
} from "./shell-command-categories.js";
import { splitToolRule } from "./tool-pattern-entry.js";
import {
  ToolPermissions,
  type ToolPermissionsFromFileParams,
  type ToolPermissionsFromRulesyncPermissionsParams,
  type ToolPermissionsSettablePaths,
} from "./tool-permissions.js";

type Permission = PermissionsConfig["permission"];

const TOOL_LABEL = "Kimchi";

/**
 * The only keys Kimchi accepts. Its schema is strict: one other key, or a value
 * of the wrong type, makes it reject the whole file, rules included.
 * https://github.com/getkimchi/kimchi/blob/v1.70.1/src/extensions/permissions/config.ts
 */
const KIMCHI_PERMISSIONS_KEYS: ReadonlySet<string> = new Set([
  "defaultMode",
  "allow",
  "deny",
  "classifierTimeoutMs",
  "classifierMaxTotalMs",
]);

const CATEGORY_TO_KIMCHI_TOOL: Record<string, string> = {
  bash: "bash",
  read: "read",
  edit: "edit",
  write: "write",
  grep: "grep",
  glob: "find",
  webfetch: "web_fetch",
  websearch: "web_search",
};
const KIMCHI_TOOL_TO_CATEGORY = invertRecord(CATEGORY_TO_KIMCHI_TOOL);
const MAPPED_CATEGORIES = Object.keys(CATEGORY_TO_KIMCHI_TOOL);

/** Categories whose patterns Kimchi matches as globs against the tool's path. */
const PATH_CATEGORIES: ReadonlySet<string> = new Set(["read", "edit", "write", "grep", "glob"]);

/**
 * Categories Kimchi can only allow or deny as a whole: outside `bash` and the
 * file tools, a rule's content is compared with the call's exact JSON input.
 */
const WHOLE_TOOL_CATEGORIES: ReadonlySet<string> = new Set(["webfetch", "websearch"]);

/** The glob that matches every path. */
const EVERY_PATH_GLOB = "**";

const lookupTool = (category: string): string | undefined =>
  lookupOwn({ record: CATEGORY_TO_KIMCHI_TOOL, key: category });

/** The canonical category of a Kimchi rule, or `undefined` for a tool rulesync does not map. */
function categoryOfRule(rule: string): string | undefined {
  const { tool } = splitToolRule(rule.trim());
  return tool === null
    ? undefined
    : lookupOwn({ record: KIMCHI_TOOL_TO_CATEGORY, key: tool.toLowerCase() });
}

/**
 * Kimchi's gateway to every MCP server, and its directory listing. A canonical
 * catch-all deny reaches them through these bare rules; nothing else maps to them.
 */
const MCP_GATEWAY_TOOL = "mcp";
const LIST_TOOL = "ls";

/** The canonical categories that name every MCP tool. */
const ALL_MCP_CATEGORIES: ReadonlySet<string> = new Set(["mcp__*", "mcp__*__*"]);

/** A glob prefix for any number of leading `./` and `../`, which a globstar does not match. */
const DOT_SEGMENTS_GLOB = `*(.|/)${EVERY_PATH_GLOB}/`;

/** A trailing slash names a directory: everything in it, in Kimchi's globs. */
const expandDirectory = (pattern: string): string =>
  pattern.endsWith("/") ? `${pattern}${EVERY_PATH_GLOB}` : pattern;

/**
 * The deny globs for a path pattern. Kimchi matches a glob against the path
 * exactly as the model wrote it, so `.env` alone would stop neither
 * `/work/app/.env` nor `./.env`. A pattern that is not absolute is therefore
 * also written behind a leading globstar and behind {@link DOT_SEGMENTS_GLOB},
 * which only ever denies more.
 */
function toDenyPathGlobs(authored: string): string[] {
  const pattern = expandDirectory(authored);
  if (pattern.startsWith(`${EVERY_PATH_GLOB}/`)) {
    return [pattern, `${DOT_SEGMENTS_GLOB}${pattern.slice(EVERY_PATH_GLOB.length + 1)}`];
  }
  if (pattern.startsWith("/") || /^[A-Za-z]:/.test(pattern)) return [pattern];
  const relative = pattern.replace(/^(?:~|\.\.?)\/(?:\.\.?\/)*/, "");
  return uniq([
    pattern,
    relative,
    `${EVERY_PATH_GLOB}/${relative}`,
    `${DOT_SEGMENTS_GLOB}${relative}`,
  ]);
}

/**
 * The deny contents for a command pattern. `?` is a literal in Kimchi, so it is
 * widened to `*`. Kimchi reads a trailing `:*` as "this prefix, alone or before
 * a space", which misses `deploy:prod` for `deploy:*`, so the literal reading is
 * written beside it, as `:**`.
 */
function toDenyCommandPatterns(authored: string): string[] {
  const pattern = authored.replaceAll("?", "*");
  return pattern.endsWith(":*") ? [pattern, `${pattern}*`] : [pattern];
}

/** Micromatch reads a leading `!` as "every path but this". */
const isNegatedPath = (category: string, pattern: string): boolean =>
  PATH_CATEGORIES.has(category) && pattern.startsWith("!");

/** Whether a catch-all pattern of a category, `**` included for paths. */
const isCatchAll = (category: string, pattern: string): boolean =>
  pattern === CATCH_ALL_PATTERN || (PATH_CATEGORIES.has(category) && pattern === EVERY_PATH_GLOB);

/** The contents of the rules for one pattern that is not a catch-all. */
function toRuleContents({
  category,
  pattern,
  action,
}: {
  category: string;
  pattern: string;
  action: "allow" | "deny";
}): string[] {
  if (WHOLE_TOOL_CATEGORIES.has(category) || isNegatedPath(category, pattern)) return [];
  if (PATH_CATEGORIES.has(category)) {
    return action === "deny" ? toDenyPathGlobs(pattern) : [expandDirectory(pattern)];
  }
  if (action === "deny") return toDenyCommandPatterns(pattern);
  // Neither reading of an allow may approve more than it says: a `?` is left
  // out, and only the literal reading of a trailing `:*` is written.
  if (pattern.includes("?")) return [];
  return [pattern.endsWith(":*") ? `${pattern}*` : pattern];
}

/**
 * The Kimchi rules for one canonical `allow` or `deny`, or an empty list when
 * Kimchi cannot express it.
 *
 * A bare `grep` or `find` also matches the Bash commands of those programs
 * (Kimchi reads a bare name as a program too), so a catch-all allow of a file
 * tool is written as `find(**)`: allowing the tool must not auto-approve
 * `find . -delete`.
 */
function toKimchiRules({
  category,
  pattern,
  action,
}: {
  category: string;
  pattern: string;
  action: "allow" | "deny";
}): string[] {
  if (action === "deny" && pattern === CATCH_ALL_PATTERN) {
    if (category === ALL_TOOLS_PERMISSION_CATEGORY) return [LIST_TOOL, MCP_GATEWAY_TOOL];
    if (ALL_MCP_CATEGORIES.has(category)) return [MCP_GATEWAY_TOOL];
  }
  const tool = lookupTool(category);
  if (tool === undefined || pattern.trim() === "") return [];
  if (isCatchAll(category, pattern)) {
    return action === "allow" && PATH_CATEGORIES.has(category)
      ? [`${tool}(${EVERY_PATH_GLOB})`]
      : [tool];
  }
  return toRuleContents({ category, pattern, action }).map((content) => `${tool}(${content})`);
}

/**
 * The canonical rules with every restriction Kimchi cannot write turned into a
 * withheld allow: the all-tools `*` category reaches the mapped tools, and an
 * `ask` (or a URL-specific `deny`) removes the allows that overlap it.
 */
function resolveRules({
  permission,
  logger,
}: {
  permission: Permission;
  logger?: Logger;
}): Permission {
  // Kimchi cannot deny one URL, and a leading `!` would negate a path, so such a
  // deny is treated like an `ask` it cannot write either: the allows it overlaps
  // are withheld.
  const source: Permission = Object.fromEntries(
    Object.entries(permission).map(([category, rules]) => [
      category,
      Object.fromEntries(
        Object.entries(rules).map(([pattern, action]): [string, PermissionAction] => [
          pattern,
          action === "deny" &&
          (isNegatedPath(category, pattern) ||
            (WHOLE_TOOL_CATEGORIES.has(category) && pattern !== CATCH_ALL_PATTERN))
            ? "ask"
            : action,
        ]),
      ),
    ]),
  );
  // A `*` deny covers commands too, even when the config has no `bash` rules.
  if (
    Object.hasOwn(source, ALL_TOOLS_PERMISSION_CATEGORY) &&
    !Object.hasOwn(source, SHELL_PERMISSION_CATEGORY)
  ) {
    source[SHELL_PERMISSION_CATEGORY] = {};
  }
  const restatesPathDeny = restatesAsCategoryRule(["deny"]);
  return withholdAllowsShadowedByAsks({
    permission: honorAllToolsRestrictions({
      permission: source,
      toolLabel: TOOL_LABEL,
      logger,
      restateAs: (params) =>
        !WHOLE_TOOL_CATEGORIES.has(params.category) && restatesPathDeny(params),
      restateIntoAbsentCategories: MAPPED_CATEGORIES.filter(
        (category) => category !== SHELL_PERMISSION_CATEGORY,
      ),
      downgradeWithheldCatchAll: true,
    }),
    toolLabel: TOOL_LABEL,
    logger,
  });
}

/** The list {@link collectUnwrittenRules} puts one authored rule in, or `undefined` when Kimchi can carry it. */
function unwrittenKind({
  category,
  pattern,
  action,
}: {
  category: string;
  pattern: string;
  action: PermissionAction;
}): "asks" | "urlRules" | "inexactRules" | "allToolsAllows" | undefined {
  if (action === "ask") return "asks";
  if (WHOLE_TOOL_CATEGORIES.has(category) && pattern !== CATCH_ALL_PATTERN) return "urlRules";
  if (isNegatedPath(category, pattern)) return "inexactRules";
  if (action === "deny") return undefined;
  if (category === ALL_TOOLS_PERMISSION_CATEGORY) return "allToolsAllows";
  return category === SHELL_PERMISSION_CATEGORY && pattern.includes("?")
    ? "inexactRules"
    : undefined;
}

/** The authored rules Kimchi's two lists cannot carry, by reason. */
function collectUnwrittenRules(permission: Permission) {
  const rulesByKind = {
    asks: [] as string[],
    urlRules: [] as string[],
    inexactRules: [] as string[],
    allToolsAllows: [] as string[],
  };
  const skippedCategories: string[] = [];
  let deniesMcpGateway = false;
  for (const [category, rules] of Object.entries(permission)) {
    const isAllTools = category === ALL_TOOLS_PERMISSION_CATEGORY;
    const deniesAll = lookupOwn({ record: rules, key: CATCH_ALL_PATTERN }) === "deny";
    if (deniesAll && (isAllTools || ALL_MCP_CATEGORIES.has(category))) deniesMcpGateway = true;
    if (!isAllTools && lookupTool(category) === undefined) {
      if (!(deniesAll && ALL_MCP_CATEGORIES.has(category))) skippedCategories.push(category);
      continue;
    }
    for (const [pattern, action] of Object.entries(rules)) {
      const kind = unwrittenKind({ category, pattern, action });
      if (kind) rulesByKind[kind].push(quoteValueForWarning(`${category}: ${pattern}`));
    }
  }
  return { ...rulesByKind, skippedCategories, deniesMcpGateway };
}

/** Say which authored rules Kimchi's two lists cannot carry, and what Kimchi does instead. */
function warnAboutUnwrittenRules({
  permission,
  logger,
}: {
  permission: Permission;
  logger?: Logger;
}): void {
  const { asks, urlRules, inexactRules, allToolsAllows, skippedCategories, deniesMcpGateway } =
    collectUnwrittenRules(permission);
  if (asks.length > 0) {
    warnWithFallback(
      logger,
      `${TOOL_LABEL} has no "ask" list, so the ask rule(s) for ${asks.join(", ")} are left out and no allow rule that ` +
        `overlaps them is written. Kimchi then goes by its mode: "default" asks before commands and edits, "auto" lets ` +
        `its classifier decide, and reading, searching and web tools run without asking in both.`,
    );
  }
  if (urlRules.length > 0) {
    warnWithFallback(
      logger,
      `${TOOL_LABEL} can allow or deny web tools only as a whole, so the rule(s) for ${urlRules.join(", ")} are left out. ` +
        `Kimchi runs web tools without asking; use a "*" deny to block them.`,
    );
  }
  if (inexactRules.length > 0) {
    warnWithFallback(
      logger,
      `${TOOL_LABEL} would read the rule(s) for ${inexactRules.join(", ")} as something else, so they are left out: ` +
        `a path with a leading "!" matches every other path, and "?" is a plain character in a command.`,
    );
  }
  if (deniesMcpGateway) {
    warnWithFallback(
      logger,
      `${TOOL_LABEL}: the catch-all deny blocks MCP calls made through the "mcp" tool. MCP tools registered directly ` +
        `("directTools" in mcp.json), the Agent tool and other tools Rulesync does not map stay under Kimchi's mode.`,
    );
  }
  if (allToolsAllows.length > 0) {
    warnWithFallback(
      logger,
      `${TOOL_LABEL} has no rule that covers every tool, so the allow rule(s) under "*" are left out.`,
    );
  }
  if (skippedCategories.length > 0) {
    warnWithFallback(
      logger,
      `${TOOL_LABEL} permissions: skipping ${skippedCategories.map((name) => quoteValueForWarning(name)).join(", ")}, which no Kimchi rule can express.` +
        (skippedCategories.some((name) => name.startsWith(MCP_CATEGORY_PREFIX))
          ? ` Kimchi calls MCP tools through one "mcp" tool; to block one, list it in "disabledTools" of its server in .rulesync/mcp.json.`
          : ""),
    );
  }
}

/** Kimchi rejects a file with an unknown key as a whole, so name the ones already there. */
function warnAboutUnknownKeys({
  existing,
  filePath,
  logger,
}: {
  existing: Record<string, unknown>;
  filePath: string;
  logger?: Logger;
}): void {
  const unknownKeys = Object.keys(existing).filter((key) => !KIMCHI_PERMISSIONS_KEYS.has(key));
  if (unknownKeys.length === 0) return;
  warnWithFallback(
    logger,
    `${filePath} holds ${unknownKeys.map((key) => quoteValueForWarning(key)).join(", ")}, which Kimchi does not accept: ` +
      `it rejects the whole file, deny rules included. Rulesync keeps what it does not own; remove the key(s) by hand.`,
  );
}

/** Kimchi tools, other than the mapped ones, that are not the name of a program. */
const KIMCHI_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "agent",
  "daemon",
  "mcp",
  "questionnaire",
  "skill",
]);

/** Whether a rule is a bare name Kimchi also matches against the program of a command. */
function isProgramRule(rule: string): boolean {
  const name = rule.trim().toLowerCase();
  return /^[a-z0-9]+$/.test(name) && name !== "bash" && !KIMCHI_ONLY_TOOLS.has(name);
}

/** Whether an allow of `ls` or `mcp` belongs to rulesync: the config rules over every tool, or every MCP tool. */
function isOwnedGatewayRule({
  rule,
  permission,
}: {
  rule: string;
  permission: Permission;
}): boolean {
  const name = rule.trim().toLowerCase();
  if (name !== LIST_TOOL && name !== MCP_GATEWAY_TOOL) return false;
  return Object.keys(permission).some(
    (category) =>
      category === ALL_TOOLS_PERMISSION_CATEGORY ||
      (name === MCP_GATEWAY_TOOL && ALL_MCP_CATEGORIES.has(category)),
  );
}

/**
 * The `allow` and `deny` lists: the canonical rules, after the existing entries
 * of every tool the canonical config does not name. Kimchi saves "always" answers
 * into this file, so entries for the other tools are the user's.
 */
export function buildKimchiRuleLists({
  permission,
  existing,
  filePath,
  logger,
}: {
  permission: Permission;
  existing: Record<string, unknown>;
  filePath: string;
  logger?: Logger;
}): { allow: string[]; deny: string[] } {
  warnAboutUnwrittenRules({ permission, logger });
  const generated: Record<"allow" | "deny", string[]> = { allow: [], deny: [] };
  const resolved = resolveRules({ permission, logger });
  for (const [category, rules] of Object.entries(resolved)) {
    for (const [pattern, action] of Object.entries(rules)) {
      if (action === "ask" || isPrototypePollutionKey(pattern)) continue;
      generated[action].push(...toKimchiRules({ category, pattern, action }));
    }
  }

  // Entries generated again are left to `generated`, so a second run writes the
  // lists in the same order.
  const keptFrom = (rules: string[], action: "allow" | "deny"): string[] =>
    rules.filter((rule) => {
      if (generated[action].includes(rule)) return false;
      const category = categoryOfRule(rule);
      return category === undefined
        ? // A bare `ls` or `mcp` deny may be the user's own, so it always stays.
          action === "deny" || !isOwnedGatewayRule({ rule, permission })
        : !Object.hasOwn(permission, category);
    });
  const askedCommands = Object.entries(
    lookupOwn({ record: resolved, key: SHELL_PERMISSION_CATEGORY }) ?? {},
  )
    .filter(([, action]) => action === "ask")
    .map(([pattern]) => ({ pattern, fromAllToolsCategory: false }));
  const overlapsAsk = createShadowingRestrictionsTest(askedCommands);
  // A bare `sudo` approves every `sudo` command, so it answers an ask on one.
  const approvesAskedProgram = (rule: string): boolean =>
    isProgramRule(rule) && overlapsAsk(`${rule.trim().toLowerCase()} *`).length > 0;
  const existingAllow = toStringArray(existing.allow);
  const existingDeny = toStringArray(existing.deny);
  const deny = uniq([...keptFrom(existingDeny, "deny"), ...generated.deny]);
  // Kimchi checks deny before allow, so an entry in both lists is dead weight.
  const allow = uniq([
    ...keptFrom(existingAllow, "allow").filter((rule) => !approvesAskedProgram(rule)),
    ...generated.allow,
  ]).filter((rule) => !deny.includes(rule));

  const removedDenies = existingDeny.filter((rule) => !deny.includes(rule));
  if (removedDenies.length > 0) {
    warnWithFallback(
      logger,
      `${filePath}: removing the deny rule(s) ${removedDenies.map((rule) => quoteValueForWarning(rule)).join(", ")}, ` +
        `which .rulesync/permissions.json does not state: Rulesync owns the rules of every tool it names. Add them there to keep them.`,
    );
  }
  const removedPrograms = existingAllow.filter(
    (rule) => approvesAskedProgram(rule) && !allow.includes(rule),
  );
  if (removedPrograms.length > 0) {
    warnWithFallback(
      logger,
      `${filePath}: removing the allow rule(s) ${removedPrograms.map((rule) => quoteValueForWarning(rule)).join(", ")}: ` +
        `Kimchi reads a bare name as a program too, so it would run commands a "bash" ask rule covers without asking.`,
    );
  }
  return { allow, deny };
}

/** Read a Kimchi rule back into a canonical category and pattern. */
function fromKimchiRule({
  rule,
  action,
}: {
  rule: string;
  action: "allow" | "deny";
}): { category: string; pattern: string } | null {
  const category = categoryOfRule(rule);
  if (category === undefined) {
    return action === "deny" && rule.trim().toLowerCase() === MCP_GATEWAY_TOOL
      ? { category: "mcp__*", pattern: CATCH_ALL_PATTERN }
      : null;
  }
  const { payload } = splitToolRule(rule.trim());
  if (payload === undefined) return { category, pattern: CATCH_ALL_PATTERN };
  const content = payload.trim();
  if (content === "" || WHOLE_TOOL_CATEGORIES.has(category) || isNegatedPath(category, content)) {
    return null;
  }
  if (category === SHELL_PERMISSION_CATEGORY) {
    // Kimchi's `x:*` is `x` with or without arguments; `x:**` is a literal `x:`.
    if (content.endsWith(":*")) return { category, pattern: `${content.slice(0, -2)} *` };
    if (content.endsWith(":**")) return { category, pattern: content.slice(0, -1) };
    return { category, pattern: content };
  }
  if (content === EVERY_PATH_GLOB) return { category, pattern: CATCH_ALL_PATTERN };
  return {
    category,
    pattern: content.startsWith(DOT_SEGMENTS_GLOB)
      ? `${EVERY_PATH_GLOB}/${content.slice(DOT_SEGMENTS_GLOB.length)}`
      : content,
  };
}

/**
 * The deny entries generate wrote as one group for one pattern, each mapped to
 * that pattern: a group counts only when it is there in full, so a hand-written
 * `**\/.env` is never folded into a `.env`.
 */
function findGeneratedDenyGroups(entries: readonly string[]): Map<string, string> {
  const present = new Set(entries);
  const sourceOf = new Map<string, string>();
  const candidates = entries.flatMap((rule) => {
    const { payload } = splitToolRule(rule);
    const category = categoryOfRule(rule);
    if (payload === undefined || category === undefined) return [];
    const group = toKimchiRules({ category, pattern: payload, action: "deny" });
    return group.length > 1 && group.every((member) => present.has(member))
      ? [{ pattern: payload, group }]
      : [];
  });
  // The widest group first: `~/.ssh/**` also holds the whole group of `.ssh/**`.
  for (const { pattern, group } of candidates.toSorted((a, b) => b.group.length - a.group.length)) {
    if (sourceOf.has(group[0] ?? "")) continue;
    for (const member of group) {
      if (!sourceOf.has(member)) sourceOf.set(member, pattern);
    }
  }
  return sourceOf;
}

/**
 * Permissions generator for Kimchi.
 *
 * Kimchi reads `.kimchi/permissions.json` (project, only after the folder is
 * trusted) and `~/.config/kimchi/harness/permissions.json` (user): strict JSON
 * with `allow` and `deny` lists of `tool` or `tool(content)` rules, a
 * `defaultMode` and two classifier timeouts. Within a file deny beats allow,
 * and a project file beats the user file. There is no `ask` list.
 *
 * rulesync owns the entries of the tools the canonical config names; the other
 * entries and keys are kept. A project file left with nothing in it is removed.
 *
 * @see https://github.com/getkimchi/kimchi/blob/v1.70.1/src/extensions/permissions/config.ts
 * @see https://github.com/getkimchi/kimchi/blob/v1.70.1/src/extensions/permissions/rules.ts
 * @see https://github.com/getkimchi/kimchi/blob/v1.70.1/docs/permission-modes.md
 */
export class KimchiPermissions extends ToolPermissions {
  constructor(params: AiFileParams) {
    super({ ...params, fileContent: params.fileContent ?? "{}" });
  }

  static getSettablePaths({
    global = false,
  }: { global?: boolean } = {}): ToolPermissionsSettablePaths {
    return {
      relativeDirPath: getKimchiRelativeDirPath({ global }),
      relativeFilePath: KIMCHI_PERMISSIONS_FILE_NAME,
    };
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
    global = false,
  }: ToolPermissionsFromFileParams): Promise<KimchiPermissions> {
    const paths = KimchiPermissions.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    return new KimchiPermissions({
      outputRoot,
      ...paths,
      fileContent: (await readFileContentOrNull(filePath)) ?? "{}",
      validate,
      global,
    });
  }

  static async fromRulesyncPermissions({
    outputRoot = process.cwd(),
    rulesyncPermissions,
    global = false,
    logger,
  }: ToolPermissionsFromRulesyncPermissionsParams): Promise<KimchiPermissions> {
    const paths = KimchiPermissions.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const fileKey = getKimchiSharedFileKey({
      global,
      relativeFilePath: KIMCHI_PERMISSIONS_FILE_NAME,
    });
    const existingContent = (await readFileContentOrNull(filePath)) ?? "";
    const existing = parseSharedConfigFile({ fileKey, fileContent: existingContent, filePath });
    warnAboutUnknownKeys({ existing, filePath, logger });
    const { allow, deny } = buildKimchiRuleLists({
      permission: rulesyncPermissions.getJson().permission,
      existing,
      filePath,
      logger,
    });

    return new KimchiPermissions({
      outputRoot,
      ...paths,
      fileContent: applySharedConfigPatch({
        fileKey,
        feature: "permissions",
        existingContent,
        patch: {
          allow: allow.length > 0 ? allow : undefined,
          deny: deny.length > 0 ? deny : undefined,
        },
        filePath,
        logger,
      }),
      validate: true,
      global,
    });
  }

  toRulesyncPermissions({ logger }: { logger?: Logger } = {}): RulesyncPermissions {
    const filePath = join(this.getRelativeDirPath(), this.getRelativeFilePath());
    const document = parseSharedConfigFile({
      fileKey: getKimchiSharedFileKey({
        global: this.global,
        relativeFilePath: KIMCHI_PERMISSIONS_FILE_NAME,
      }),
      fileContent: this.getFileContent(),
      filePath,
    });
    const permission: Permission = {};
    const skipped: string[] = [];
    for (const action of ["allow", "deny"] as const) {
      const entries = toStringArray(document[action]);
      const generatedFrom = action === "deny" ? findGeneratedDenyGroups(entries) : new Map();
      for (const rule of entries) {
        const pattern: string | undefined = generatedFrom.get(rule);
        const category = categoryOfRule(rule);
        const parsed =
          pattern !== undefined && category !== undefined
            ? { category, pattern }
            : fromKimchiRule({ rule, action });
        if (parsed === null) {
          skipped.push(rule);
          continue;
        }
        if (skipsReservedPermissionName({ toolLabel: TOOL_LABEL, ...parsed, logger })) continue;
        const rules = getOrCreateOwn({
          record: permission,
          key: parsed.category,
          create: () => ({}),
        });
        // Kimchi checks deny first, so a rule in both lists is a deny.
        rules[parsed.pattern] = action;
      }
    }
    if (skipped.length > 0) {
      warnWithFallback(
        logger,
        `${filePath}: not importing the rule(s) ${skipped.map((rule) => quoteValueForWarning(rule)).join(", ")}, which have no Rulesync equivalent.`,
      );
    }
    return this.toRulesyncPermissionsDefault({
      fileContent: JSON.stringify({ permission }, null, 2),
      outputRoot: getKimchiRulesyncOutputRoot({
        nativeOutputRoot: this.outputRoot,
        global: this.global,
      }),
    });
  }
}
