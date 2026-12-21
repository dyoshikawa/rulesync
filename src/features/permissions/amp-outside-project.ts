import type { PermissionAction, PermissionsConfig } from "../../types/permissions.js";
import { type Logger, warnWithFallback } from "../../utils/logger.js";
import { getOrCreateOwn, lookupOwn } from "../../utils/own-lookup.js";
import { AMP_SHELL_TOOL_NAMES, isRegexPattern } from "./amp-permissions-plugin.js";
import { isStricterAction, sortRulesByActionPriority } from "./single-action-collapse.js";

/**
 * The canonical categories the other tools read for Amp's built-in tools.
 * Amp's import names a category after the Amp tool (`Read`), which a target
 * keying its rules by the canonical name (`read`) never matches. A category
 * also stands for an Amp tool of its own name in any case (`grep` for
 * `Grep`), so a tool missing here is still found by its name.
 */
const AMP_TOOLS_BY_CATEGORY: ReadonlyArray<readonly [string, readonly string[]]> = [
  ["bash", ["Bash", "shell_command"]],
  ["read", ["Read"]],
  ["edit", ["edit_file", "undo_edit", "format_file"]],
  ["write", ["create_file"]],
  ["grep", ["Grep"]],
  ["glob", ["glob"]],
  ["webfetch", ["read_web_page"]],
  ["websearch", ["web_search"]],
  ["agent", ["Task"]],
];

const ALL_TOOLS_CATEGORY = "*";

/**
 * An imported Amp restriction with a `path` pattern that also matches files
 * outside the project: `tool` is the entry's Amp tool name or glob, and
 * `rules` the canonical rules imported for it.
 */
export type OutsideReachingRestriction = {
  tool: string;
  rules: Record<string, PermissionAction>;
};

function isShellToolName(name: string): boolean {
  return AMP_SHELL_TOOL_NAMES.has(name.toLowerCase());
}

/** Amp's plugin glob: `*` matches any run of characters, the rest is literal. */
function starGlobToRegExp({ glob, ignoreCase }: { glob: string; ignoreCase: boolean }): RegExp {
  const source = glob
    .split("*")
    .map((part) => part.replace(/[.*+?^$()|{}[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${source}$`, ignoreCase ? "is" : "s");
}

/**
 * Whether Amp's rule `tool` (a glob, or a `/regex/` in an entry the `amp`
 * override keeps) matches the tool `name`, as Amp's plugin decides it: a
 * shell tool name matches every shell tool. A regex that does not compile
 * matches every tool, as a restriction does in the plugin.
 */
function ampToolMatches({
  tool,
  name,
  ignoreCase = false,
}: {
  tool: string;
  name: string;
  ignoreCase?: boolean;
}): boolean {
  if (isShellToolName(tool) && isShellToolName(name)) return true;
  if (isRegexPattern(tool)) {
    try {
      return new RegExp(tool.slice(1, -1), ignoreCase ? "i" : "").test(name);
    } catch {
      return true;
    }
  }
  return starGlobToRegExp({ glob: tool, ignoreCase }).test(name);
}

/** Whether two `*` globs match a common string. */
function starGlobsIntersect(first: string, second: string): boolean {
  const known = new Map<number, boolean>();
  const visit = (i: number, j: number): boolean => {
    const key = i * (second.length + 1) + j;
    const cached = known.get(key);
    if (cached !== undefined) return cached;
    let result: boolean;
    if (i === first.length && j === second.length) {
      result = true;
    } else if (first[i] === "*") {
      result = visit(i + 1, j) || (j < second.length && visit(i, j + 1));
    } else if (second[j] === "*") {
      result = visit(i, j + 1) || (i < first.length && visit(i + 1, j));
    } else {
      result =
        i < first.length && j < second.length && first[i] === second[j] && visit(i + 1, j + 1);
    }
    known.set(key, result);
    return result;
  };
  return visit(0, 0);
}

/**
 * Whether two Amp rule tools can match the same tool. A regex beside
 * anything but a plain name is taken to overlap it.
 */
function ampToolsOverlap(first: string, second: string): boolean {
  if (isShellToolName(first) && isShellToolName(second)) return true;
  if (isRegexPattern(first) || isRegexPattern(second)) {
    const [regex, other] = isRegexPattern(first) ? [first, second] : [second, first];
    if (isRegexPattern(other) || other.includes("*")) return true;
    return ampToolMatches({ tool: regex, name: other });
  }
  return starGlobsIntersect(first, second);
}

/** The canonical categories of the Amp tools `tool` matches. */
function canonicalCategoriesOf(tool: string): string[] {
  return AMP_TOOLS_BY_CATEGORY.filter(
    ([category, names]) =>
      ampToolMatches({ tool, name: category, ignoreCase: true }) ||
      names.some((name) => ampToolMatches({ tool, name })),
  )
    .map(([category]) => category)
    .filter((category) => category !== tool);
}

function allowPatterns(rules: Record<string, PermissionAction> | undefined): string[] {
  return rules === undefined
    ? []
    : Object.keys(rules).filter((pattern) => rules[pattern] === "allow");
}

function quoteList(items: string[]): string {
  return items.map((item) => JSON.stringify(item)).join(", ");
}

/**
 * Keep the other tools from the files outside the project that an Amp `path`
 * restriction kept Amp from. The project-relative patterns imported for it do
 * not cover those files (`*\/.ssh/*` matches `~/.ssh/id_rsa` in Amp), so for
 * each `restriction`:
 *
 * - its rules are also written under the canonical categories of the Amp
 *   tools it applies to (`read` for `Read`), which the targets keying their
 *   rules by those names read;
 * - every allow of a category naming a tool it applies to (that category, a
 *   glob such as `Re*` or `Read` beside the other, or a canonical one) is
 *   imported as `ask`;
 * - each allow of the all-tools `*` category becomes an `ask` on the same
 *   pattern in those categories, which overrides it for them, unless they
 *   already have a rule there; when the restriction applies to every tool,
 *   the `*` allows themselves become `ask`.
 *
 * Returns the categories it changed, which Amp keeps its own rules for: Amp
 * itself still has the entry.
 */
export function protectFilesOutsideProject({
  permission,
  restrictions,
  logger,
}: {
  permission: PermissionsConfig["permission"];
  restrictions: readonly OutsideReachingRestriction[];
  logger?: Logger;
}): Set<string> {
  const changed = new Set<string>();
  for (const { tool, rules } of restrictions) {
    const canonical = canonicalCategoriesOf(tool);
    for (const category of canonical) {
      const bucket = getOrCreateOwn({ record: permission, key: category, create: () => ({}) });
      for (const [pattern, action] of Object.entries(rules)) {
        if (isStricterAction({ action, existing: lookupOwn({ record: bucket, key: pattern }) })) {
          bucket[pattern] = action;
          changed.add(category);
        }
      }
    }

    const allToolsAllows = allowPatterns(
      lookupOwn({ record: permission, key: ALL_TOOLS_CATEGORY }),
    );
    const reached = Object.keys(permission).filter(
      (category) =>
        category !== ALL_TOOLS_CATEGORY &&
        (canonical.includes(category) || ampToolsOverlap(category, tool)),
    );
    const asked: string[] = [];
    for (const category of reached) {
      const bucket = lookupOwn({ record: permission, key: category });
      if (bucket === undefined) continue;
      for (const pattern of allowPatterns(bucket)) {
        bucket[pattern] = "ask";
        asked.push(`"${category}" ${JSON.stringify(pattern)}`);
        changed.add(category);
      }
      for (const pattern of allToolsAllows) {
        if (Object.hasOwn(bucket, pattern)) continue;
        bucket[pattern] = "ask";
        asked.push(`"${category}" ${JSON.stringify(pattern)} (for the "*" allow)`);
        changed.add(category);
      }
    }
    if (!isRegexPattern(tool) && /^\*+$/.test(tool)) {
      const allTools = lookupOwn({ record: permission, key: ALL_TOOLS_CATEGORY });
      for (const pattern of allToolsAllows) {
        if (allTools === undefined) break;
        allTools[pattern] = "ask";
        asked.push(`"*" ${JSON.stringify(pattern)}`);
        changed.add(ALL_TOOLS_CATEGORY);
      }
    }

    if (canonical.length === 0 && asked.length === 0) continue;
    const copied =
      canonical.length > 0
        ? ` writes its rules under ${quoteList(canonical)} too, the names the other tools read for the Amp tools it applies to,`
        : "";
    const capped = asked.length > 0 ? ` imports ${asked.join(", ")} as "ask",` : "";
    warnWithFallback(
      logger,
      `Amp: a "path" pattern of a "${tool}" entry in "amp.permissions" also matches files outside the project (in the home directory, say), which the project-relative patterns imported for the other tools do not cover. So that the other tools do not reach those files unasked, the import${copied}${capped} and Amp keeps its own rules in "amp.permission".`,
    );
  }
  for (const category of changed) {
    const rules = lookupOwn({ record: permission, key: category });
    if (rules !== undefined) permission[category] = sortRulesByActionPriority(rules);
  }
  return changed;
}
