import type { PermissionAction, PermissionsConfig } from "../../types/permissions.js";
import { globsIntersect, matchesGlob } from "../../utils/glob.js";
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
 * The canonical categories whose rules name paths, which a `path` restriction
 * is about, and which name no Amp tool, so Amp's plugin never applies a copy
 * there to Amp. `glob` is left out: it is also Amp's own tool name.
 */
const PATH_CATEGORIES: ReadonlySet<string> = new Set(["read", "edit", "write", "grep"]);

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

/**
 * Glob syntax `matchesGlob` does not read the way a target's tool matcher
 * might: braces and `\`. A name glob holding one is taken to match every
 * name, which only adds restrictions.
 */
const UNMODELED_NAME_GLOB_SYNTAX = /[{}\\]/;

/** Whether a name glob has any wildcard: `*`, `?`, a `[...]` class, or syntax not modelled. */
function hasNameWildcard(glob: string): boolean {
  return /[*?[\]]/.test(glob) || UNMODELED_NAME_GLOB_SYNTAX.test(glob);
}

/**
 * A name glob widened to every name OpenCode's `Wildcard.match` (and so Kilo's
 * and MiMo Code's) matches it with: a trailing ` *` is optional there, so
 * `external_directory *` also matches `external_directory` and `* *` every
 * name. The ` *` becomes `*` (`X*`), which matches both spellings and only
 * adds names.
 */
function withOptionalTrailingWildcard(glob: string): string {
  return glob.endsWith(" *") ? `${glob.slice(0, -2)}*` : glob;
}

/**
 * Whether the tool-name glob `glob` matches `name`, read as widely as any
 * target reads it: `*` is any run of characters, `?` one character (OpenCode
 * reads it so, while Amp's plugin takes it literally), `[...]` a class, as
 * `matchesGlob` has them, and a trailing ` *` optional, as OpenCode reads it
 * (see {@link withOptionalTrailingWildcard}).
 */
function nameGlobMatches({
  glob,
  name,
  ignoreCase,
}: {
  glob: string;
  name: string;
  ignoreCase: boolean;
}): boolean {
  if (UNMODELED_NAME_GLOB_SYNTAX.test(glob)) return true;
  const widened = withOptionalTrailingWildcard(glob);
  return ignoreCase
    ? matchesGlob(widened.toLowerCase(), name.toLowerCase())
    : matchesGlob(widened, name);
}

/**
 * Whether Amp's rule `tool` (a glob, or a `/regex/` in an entry the `amp`
 * override keeps) matches the tool `name`, as Amp's plugin decides it: a
 * shell tool name matches every shell tool. A regex that does not compile
 * matches every tool, as a restriction does in the plugin. A glob is read as
 * {@link nameGlobMatches} reads it.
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
  return nameGlobMatches({ glob: tool, name, ignoreCase });
}

/**
 * Whether two rule tools can match the same tool, in any case: a category
 * names an Amp tool (`Read`) and, for the other tools, a canonical category
 * (`read`), so `read*` reaches both. Globs are compared as
 * {@link nameGlobMatches} reads them (`?ead` reaches `read`, `e* *`
 * reaches `external_directory`), with `globsIntersect`; a regex beside
 * anything but a plain name, or a glob with syntax that is not modelled, is
 * taken to overlap it.
 */
export function toolsOverlap(first: string, second: string): boolean {
  if (isShellToolName(first) && isShellToolName(second)) return true;
  if (isRegexPattern(first) || isRegexPattern(second)) {
    const [regex, other] = isRegexPattern(first) ? [first, second] : [second, first];
    if (isRegexPattern(other) || hasNameWildcard(other)) return true;
    return ampToolMatches({ tool: regex, name: other, ignoreCase: true });
  }
  if (UNMODELED_NAME_GLOB_SYNTAX.test(first) || UNMODELED_NAME_GLOB_SYNTAX.test(second)) {
    return true;
  }
  return globsIntersect(
    withOptionalTrailingWildcard(first).toLowerCase(),
    withOptionalTrailingWildcard(second).toLowerCase(),
  );
}

/**
 * Whether `tool` is a glob of nothing but `*`, which matches every tool, with
 * a trailing ` *` read as optional (`* *`, as OpenCode reads it).
 */
function matchesEveryTool(tool: string): boolean {
  return !isRegexPattern(tool) && /^\*+$/.test(withOptionalTrailingWildcard(tool));
}

/**
 * The canonical path categories a `path` restriction on `tool` is copied to:
 * those of the Amp tools it matches (`read` for `Read`, all four for a
 * restriction on every tool), other than its own category. They name no Amp
 * tool, so Amp's plugin never applies the copies to Amp; the copies matter
 * where a target drops or never matches a rule under the all-tools `*` key
 * (Codex CLI skips it, Claude Code writes `*(...)`, which names no tool) or
 * keys its tools by these names (OpenCode's `read`).
 */
function copyCategoriesOf(tool: string): string[] {
  return canonicalCategoriesOf(tool).filter(
    (category) => category !== tool && PATH_CATEGORIES.has(category),
  );
}

/**
 * The canonical categories of the Amp tools `tool` matches: those it matches
 * by an Amp tool name (`Read`), or by the category's own name in any case.
 */
function canonicalCategoriesOf(tool: string): string[] {
  return AMP_TOOLS_BY_CATEGORY.filter(
    ([category, names]) =>
      ampToolMatches({ tool, name: category, ignoreCase: true }) ||
      names.some((name) => ampToolMatches({ tool, name })),
  ).map(([category]) => category);
}

/**
 * The category every tool with a permission for files outside the project
 * reads it from (OpenCode's `external_directory`, Vibe's `outside_workdir`).
 */
const OUTSIDE_PROJECT_CATEGORY = "external_directory";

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
 * - its rules are also written under the canonical path categories of the
 *   Amp tools it applies to (`read` for `Read`; see {@link copyCategoriesOf}),
 *   which the targets keying their rules by those names read;
 * - every allow of a category that can name a tool it applies to, in any
 *   case (that category, a glob such as `Re*` or `read*`, or a canonical
 *   one such as `read`), or `external_directory` (a glob such as `e*`, or
 *   `e* *`, whose trailing ` *` OpenCode reads as optional), is imported as
 *   `ask`;
 * - each allow of the all-tools `*` category gets an `ask` on the same
 *   pattern under `external_directory`, the permission the tools that read
 *   the `*` allow as covering files outside the project (OpenCode and its
 *   forks) ask it for; the other tools ignore or skip that category, as
 *   they do the `*` allow, so their reads in the project stay as they were.
 *   When the restriction applies to every tool, the `*` allows themselves
 *   become `ask`.
 *
 * Returns the categories of `permission` (Amp's tools) whose rules it
 * changed, which Amp keeps its own rules for: Amp itself still has the
 * entry. A category it created is one Amp's plugin does not read, so Amp
 * needs no rules of its own there, and giving it some would keep the shared
 * rules of that category from Amp.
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
  const ampCategories = new Set(Object.keys(permission));
  const changed = new Set<string>();
  for (const { tool, rules } of restrictions) {
    const canonical = copyCategoriesOf(tool);
    for (const category of canonical) {
      const bucket = getOrCreateOwn({ record: permission, key: category, create: () => ({}) });
      for (const [pattern, action] of Object.entries(rules)) {
        if (isStricterAction({ action, existing: lookupOwn({ record: bucket, key: pattern }) })) {
          bucket[pattern] = action;
          changed.add(category);
        }
      }
    }

    // `external_directory` too: OpenCode asks it before a tool touches a file
    // outside the project, and it is the only check there for a tool whose
    // permission resource is not the path (`grep` matches the search
    // pattern), so an allow on a glob such as `e*` must not grant it.
    const named = [tool, ...canonicalCategoriesOf(tool), OUTSIDE_PROJECT_CATEGORY];
    const reached = Object.keys(permission).filter(
      (category) =>
        category !== ALL_TOOLS_CATEGORY && named.some((name) => toolsOverlap(category, name)),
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
    }
    const allToolsAllows = allowPatterns(
      lookupOwn({ record: permission, key: ALL_TOOLS_CATEGORY }),
    );
    if (matchesEveryTool(tool)) {
      const allTools = lookupOwn({ record: permission, key: ALL_TOOLS_CATEGORY });
      for (const pattern of allToolsAllows) {
        if (allTools === undefined) break;
        allTools[pattern] = "ask";
        asked.push(`"*" ${JSON.stringify(pattern)}`);
        changed.add(ALL_TOOLS_CATEGORY);
      }
    } else if (allToolsAllows.length > 0) {
      const outside = getOrCreateOwn({
        record: permission,
        key: OUTSIDE_PROJECT_CATEGORY,
        create: () => ({}),
      });
      for (const pattern of allToolsAllows) {
        if (
          !isStricterAction({
            action: "ask",
            existing: lookupOwn({ record: outside, key: pattern }),
          })
        ) {
          continue;
        }
        outside[pattern] = "ask";
        asked.push(`"${OUTSIDE_PROJECT_CATEGORY}" ${JSON.stringify(pattern)} (for the "*" allow)`);
        changed.add(OUTSIDE_PROJECT_CATEGORY);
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
  return new Set([...changed].filter((category) => ampCategories.has(category)));
}
