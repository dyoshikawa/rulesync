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
 * The deny globs for a path pattern. Kimchi matches a glob against the path
 * exactly as the model wrote it, relative or absolute, so `.env` alone would
 * not stop `/work/app/.env`. A relative or `~/` pattern is therefore also
 * written behind a leading globstar, which only ever denies more.
 */
function toDenyPathGlobs(pattern: string): string[] {
  if (pattern.startsWith("/") || pattern.startsWith("**/") || /^[A-Za-z]:/.test(pattern)) {
    return [pattern];
  }
  const relative = pattern.replace(/^(?:~|\.)\//, "");
  return uniq([pattern, relative, `${EVERY_PATH_GLOB}/${relative}`]);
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
  const tool = lookupTool(category);
  if (tool === undefined || pattern.trim() === "") return [];
  if (pattern === CATCH_ALL_PATTERN) {
    return action === "allow" && PATH_CATEGORIES.has(category)
      ? [`${tool}(${EVERY_PATH_GLOB})`]
      : [tool];
  }
  if (WHOLE_TOOL_CATEGORIES.has(category)) return [];
  const contents =
    action === "deny" && PATH_CATEGORIES.has(category) ? toDenyPathGlobs(pattern) : [pattern];
  return contents.map((content) => `${tool}(${content})`);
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
  // Kimchi cannot deny one URL, so such a deny is treated like an `ask` it
  // cannot write either: the allows it overlaps are withheld.
  const source: Permission = Object.fromEntries(
    Object.entries(permission).map(([category, rules]) => [
      category,
      WHOLE_TOOL_CATEGORIES.has(category)
        ? Object.fromEntries(
            Object.entries(rules).map(([pattern, action]): [string, PermissionAction] => [
              pattern,
              action === "deny" && pattern !== CATCH_ALL_PATTERN ? "ask" : action,
            ]),
          )
        : rules,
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

/** Say which authored rules Kimchi's two lists cannot carry, and what Kimchi does instead. */
function warnAboutUnwrittenRules({
  permission,
  logger,
}: {
  permission: Permission;
  logger?: Logger;
}): void {
  const asks: string[] = [];
  const urlRules: string[] = [];
  const skippedCategories: string[] = [];
  let hasMcpCategory = false;
  let hasAllToolsAllow = false;
  for (const [category, rules] of Object.entries(permission)) {
    const isAllTools = category === ALL_TOOLS_PERMISSION_CATEGORY;
    if (!isAllTools && lookupTool(category) === undefined) {
      skippedCategories.push(category);
      if (category.startsWith(MCP_CATEGORY_PREFIX)) hasMcpCategory = true;
      continue;
    }
    for (const [pattern, action] of Object.entries(rules)) {
      const label = quoteValueForWarning(`${category}: ${pattern}`);
      if (action === "ask") {
        asks.push(label);
      } else if (WHOLE_TOOL_CATEGORIES.has(category) && pattern !== CATCH_ALL_PATTERN) {
        urlRules.push(label);
      } else if (isAllTools && action === "allow") {
        hasAllToolsAllow = true;
      }
    }
  }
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
  if (hasAllToolsAllow) {
    warnWithFallback(
      logger,
      `${TOOL_LABEL} has no rule that covers every tool, so the allow rule(s) under "*" are left out.`,
    );
  }
  if (skippedCategories.length > 0) {
    warnWithFallback(
      logger,
      `${TOOL_LABEL} permissions: skipping ${skippedCategories.map((name) => quoteValueForWarning(name)).join(", ")}, which no Kimchi rule can express.` +
        (hasMcpCategory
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
  for (const [category, rules] of Object.entries(resolveRules({ permission, logger }))) {
    for (const [pattern, action] of Object.entries(rules)) {
      if (action === "ask" || isPrototypePollutionKey(pattern)) continue;
      generated[action].push(...toKimchiRules({ category, pattern, action }));
    }
  }

  // Entries generated again are left to `generated`, so a second run writes the
  // lists in the same order.
  const keptFrom = (rules: string[], regenerated: string[]): string[] =>
    rules.filter((rule) => {
      const category = categoryOfRule(rule);
      return (
        !regenerated.includes(rule) &&
        (category === undefined || !Object.hasOwn(permission, category))
      );
    });
  const existingDeny = toStringArray(existing.deny);
  const deny = uniq([...keptFrom(existingDeny, generated.deny), ...generated.deny]);
  // Kimchi checks deny before allow, so an entry in both lists is dead weight.
  const allow = uniq([
    ...keptFrom(toStringArray(existing.allow), generated.allow),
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
  return { allow, deny };
}

/** Read a Kimchi rule back into a canonical category and pattern. */
function fromKimchiRule(rule: string): { category: string; pattern: string } | null {
  const category = categoryOfRule(rule);
  if (category === undefined) return null;
  const { payload } = splitToolRule(rule.trim());
  if (payload === undefined) return { category, pattern: CATCH_ALL_PATTERN };
  const content = payload.trim();
  if (content === "" || WHOLE_TOOL_CATEGORIES.has(category)) return null;
  if (category === SHELL_PERMISSION_CATEGORY && content.endsWith(":*")) {
    return { category, pattern: `${content.slice(0, -2)} *` };
  }
  return {
    category,
    pattern:
      PATH_CATEGORIES.has(category) && content === EVERY_PATH_GLOB ? CATCH_ALL_PATTERN : content,
  };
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
 * entries and keys are kept, and the file is never deleted.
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
      for (const rule of entries) {
        // The globstar twin `toDenyPathGlobs` adds says nothing new.
        if (action === "deny" && entries.includes(rule.replace(`(${EVERY_PATH_GLOB}/`, "("))) {
          if (rule.includes(`(${EVERY_PATH_GLOB}/`)) continue;
        }
        const parsed = fromKimchiRule(rule);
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
