import { invertRecord, lookupOwn } from "../../utils/own-lookup.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";
import {
  isMatcherName,
  joinUnmatchableNameList,
  MATCHER_TOKEN_PATTERN,
} from "./hook-matcher-tool-names.js";

/**
 * How Kiro reads the `matcher` of a tool hook in `.kiro/hooks/*.json`:
 *
 * - Without a regex character (`\ ^ $ ( ) [ ] { } | +`) it is one selector. It
 *   matches a tool whose ID or tags (`read`, `write`, `shell`, `@mcp`,
 *   `@<server>`, ...) equal it, `*` and `?` being wildcards, and it is also
 *   tried as an unanchored regex on the ID.
 * - With one of them it is only an unanchored regex on the ID: tags such as
 *   `write` or `@mcp` are not looked at.
 *
 * A comma has no meaning in either form, so `a, b` never matches.
 * @see https://kiro.dev/docs/hooks/types/#pre-tool-use
 */
const REGEX_CHARACTER_PATTERN = /[\\^$()[\]{}|+]/;
/** The same characters without `|`, which also separates the names of a list. */
const NON_LIST_CHARACTER_PATTERN = /[\\^$()[\]{}+]/;

/** In `read,*` the wildcard repeats the comma, so Kiro does match `read` there. */
const UNSPLIT_COMMA_PATTERN = /,[*?]/;

/** The triggers (and the agent-config events) whose matcher selects a tool. */
const KIRO_TOOL_TRIGGERS: ReadonlySet<string> = new Set([
  "PreToolUse",
  "PostToolUse",
  "PermissionRequest",
]);
/** The triggers whose matcher is a plain regex on a name. */
const KIRO_NAME_REGEX_TRIGGERS: ReadonlySet<string> = new Set([
  "SubagentStop",
  "PreCompact",
  "PostCompact",
]);
const KIRO_AGENT_CONFIG_TOOL_EVENTS: ReadonlySet<string> = new Set(["preToolUse", "postToolUse"]);

/**
 * The Kiro tool IDs that do what a Claude Code tool does. These are IDs and
 * not the categories: `write` also covers `delete_file` and `read` every
 * search tool, so a hook that answers `allow` would approve more than its
 * author wrote.
 * @see https://kiro.dev/docs/tools/
 */
const CANONICAL_TO_KIRO_TOOL_IDS: Readonly<Record<string, readonly string[]>> = {
  Bash: ["execute_bash", "execute_pwsh", "control_bash_process", "control_pwsh_process"],
  // The IDE's `read_code` returns small files whole, its `edit_code` is behind a
  // setting, and its `semantic_rename` edits files but has no tags, so not even
  // the category `write` covers it.
  Read: ["read_file", "read_code"],
  Edit: ["str_replace", "edit_code", "semantic_rename"],
  Write: ["fs_write", "fs_append"],
  Grep: ["grep_search"],
  Glob: ["file_search"],
  WebFetch: ["web_fetch"],
  WebSearch: ["remote_web_search", "web_search"],
};
const TRANSLATED_IDS: ReadonlySet<string> = new Set(
  Object.values(CANONICAL_TO_KIRO_TOOL_IDS).flat(),
);

/** The names CLI 2.x uses. It has one tool for creating and editing files. */
const CANONICAL_TO_KIRO_2X_TOOL_NAMES: Readonly<Record<string, string>> = {
  // The alias rather than `execute_bash`, which is `execute_cmd` on Windows.
  Bash: "shell",
  Read: "fs_read",
  Edit: "fs_write",
  Write: "fs_write",
  Grep: "grep",
  Glob: "glob",
  WebFetch: "web_fetch",
  WebSearch: "web_search",
};
const KIRO_2X_TO_CANONICAL_MATCHER: Readonly<Record<string, string>> = {
  ...invertRecord(CANONICAL_TO_KIRO_2X_TOOL_NAMES),
  fs_write: "Edit|Write",
};

/** Other Claude Code tool names, none of which a Kiro tool has. */
const UNTRANSLATED_CANONICAL_NAMES: ReadonlySet<string> = new Set([
  "MultiEdit",
  "NotebookEdit",
  "NotebookRead",
  "Task",
  "Agent",
  "TodoWrite",
  "Skill",
  "AskUserQuestion",
  "ExitPlanMode",
  "BashOutput",
  "KillShell",
]);

type KiroTool = { id: string; tags: readonly string[] };

const KIRO_CATEGORY_TOOLS: Readonly<Record<string, readonly string[]>> = {
  read: [
    "read_file",
    "read_files",
    "read_code",
    "list_directory",
    "file_search",
    "grep_search",
    "get_diagnostics",
    "introspect",
    "code",
  ],
  write: ["fs_write", "fs_append", "str_replace", "edit_code", "delete_file", "code"],
  shell: [
    "execute_bash",
    "execute_pwsh",
    "control_bash_process",
    "control_pwsh_process",
    "list_processes",
    "get_process_output",
  ],
  web: ["web_fetch", "web_search", "remote_web_search"],
  subagent: ["invoke_sub_agent"],
  spec: [],
  context: ["disclose_context"],
};
/** Built-in tools in none of the categories. */
const UNCATEGORIZED_TOOLS: readonly string[] = ["createHook", "kiro_powers"];
/** IDE tools without any tag, which only their ID selects. */
const UNTAGGED_TOOLS: readonly string[] = ["semantic_rename", "smart_relocate"];
/** Tool IDs Kiro lets stand for each other in a selector. */
const KIRO_TOOL_ID_ALIASES: Readonly<Record<string, string>> = {
  execute_bash: "execute_pwsh",
  execute_pwsh: "execute_bash",
  control_bash_process: "control_pwsh_process",
  control_pwsh_process: "control_bash_process",
};
const KIRO_2X_CATEGORY_TOOLS: Readonly<Record<string, readonly string[]>> = {
  read: ["fs_read", "grep", "glob", "code", "introspect", "tool_search"],
  write: ["fs_write", "code"],
  shell: ["execute_bash", "execute_cmd"],
  web: ["web_fetch", "web_search"],
  subagent: ["use_subagent"],
};

function isClaudeCodeToolName(name: string): boolean {
  return (
    Object.hasOwn(CANONICAL_TO_KIRO_TOOL_IDS, name) ||
    UNTRANSLATED_CANONICAL_NAMES.has(name) ||
    name.startsWith("mcp__")
  );
}

/** A category or an `@` selector: Kiro finds it in the tags of a tool only. */
function isTagSelector(name: string): boolean {
  return name.startsWith("@") || Object.hasOwn(KIRO_CATEGORY_TOOLS, name);
}

function splitNames(matcher: string): string[] {
  const names = matcher
    .split(/[|,]/)
    .map((name) => name.trim())
    .filter((name) => name !== "");
  return [...new Set(names)];
}

function compileRegex(source: string): RegExp | undefined {
  try {
    return new RegExp(source);
  } catch {
    return undefined;
  }
}

/** One regex for exactly these tool IDs. */
function exactIdsRegex(ids: readonly string[]): string {
  return ids.length === 1 ? `^${ids[0]}$` : `^(?:${ids.join("|")})$`;
}

/**
 * Whether no part of a `|` list can match as the regex Kiro reads it as, so
 * that writing it differently cannot stop a hook that runs today. Tool IDs
 * have no spaces, commas or `@`, and none is a Claude Code name.
 */
function neverMatchesAsRegex(matcher: string): boolean {
  if (compileRegex(matcher) === undefined) return true;
  return matcher
    .split("|")
    .every(
      (part) =>
        /,|^\s(?![*?])|\s$|^@/.test(part) ||
        Object.hasOwn(CANONICAL_TO_KIRO_TOOL_IDS, part) ||
        UNTRANSLATED_CANONICAL_NAMES.has(part),
    );
}

/** Whether every tool `b` selects is one that `a` selects. */
function covers(a: string, b: string): boolean {
  if (a === "*") return true;
  if (Object.hasOwn(KIRO_CATEGORY_TOOLS, a) && KIRO_CATEGORY_TOOLS[a]?.includes(b)) return true;
  if (a.startsWith("@")) {
    if (a === "@mcp") return b.startsWith("@") && b !== "@builtin" && b !== "@powers";
    return b.startsWith(`${a}/`);
  }
  // A plain name also matches every ID that contains it.
  return /^[\w-]+$/.test(a) && /^[\w-]+$/.test(b) && !isTagSelector(b) && b.includes(a);
}

/** Drop each name another name of the list already covers. */
function dropCovered(names: readonly string[]): string[] {
  return names.filter((name) => !names.some((other) => other !== name && covers(other, name)));
}

/**
 * Write a list as separate matchers: one regex for the Claude Code names, and
 * one entry for each other name, which keeps categories and `@` selectors
 * working.
 */
function splitNameList(matcher: string): string[] {
  const names = splitNames(matcher);
  const ids = [...new Set(names.flatMap((name) => idsOf(name)))];
  const leftover = names.filter((name) => UNTRANSLATED_CANONICAL_NAMES.has(name));
  const untranslated = names.filter((name) => idsOf(name).length === 0 && !leftover.includes(name));
  // A name that matches today also matches each ID that contains it, which a
  // category or an exact ID does not, so it is only left out of a dead list.
  const others = neverMatchesAsRegex(matcher)
    ? dropCovered(untranslated).filter((name) => !ids.includes(name))
    : untranslated;
  const remainingIds = ids.filter((id) => !others.some((other) => covers(other, id)));
  if (remainingIds.length === 0 && others.length === 0) return [matcher];
  const first = [...(remainingIds.length > 0 ? [exactIdsRegex(remainingIds)] : []), ...leftover];
  return [
    ...(first.length > 0 ? [first.join("|")] : []),
    ...others.map((name) => translateRegexNames(name)),
  ];
}

function idsOf(name: string): readonly string[] {
  return Object.hasOwn(CANONICAL_TO_KIRO_TOOL_IDS, name)
    ? (CANONICAL_TO_KIRO_TOOL_IDS[name] ?? [])
    : [];
}

/**
 * Replace the Claude Code names inside a regex. Left as written when a name is
 * under a quantifier or the regex has a negative lookaround: there the
 * replacement could match less, or far more, than the regex does now.
 */
function translateRegexNames(matcher: string): string {
  if (compileRegex(matcher) === undefined || /\(\?<?!/.test(matcher)) return matcher;
  // An `@` selector is compared with the tags, where a server may be `@Bash`.
  if (matcher.includes("@") && !REGEX_CHARACTER_PATTERN.test(matcher)) return matcher;
  let quantified = false;
  const translated = matcher.replace(MATCHER_TOKEN_PATTERN, (token, offset: number) => {
    const ids = isMatcherName(token) ? idsOf(token) : [];
    // `@Bash` and `@server/Read` name an MCP server and its tool.
    if (ids.length === 0 || /[@/]$/.test(matcher.slice(0, offset))) return token;
    if (/^[*?+{]/.test(matcher.slice(offset + token.length))) quantified = true;
    return ids.length === 1 ? (ids[0] ?? token) : `(?:${ids.join("|")})`;
  });
  return quantified ? matcher : translated;
}

function translateToolMatcher(matcher: string): string[] {
  const singleIds = idsOf(matcher.trim());
  if (singleIds.length > 0) return [exactIdsRegex(singleIds)];
  const compiles = compileRegex(matcher) !== undefined;
  // An empty alternative (`Edit|`) matches every tool.
  if (compiles && matcher.includes("|") && matcher.split("|").includes("")) return [matcher];
  const isList =
    /[|,]/.test(matcher) &&
    !NON_LIST_CHARACTER_PATTERN.test(matcher) &&
    !UNSPLIT_COMMA_PATTERN.test(matcher) &&
    splitNames(matcher).length > 0;
  if (!isList) return [translateRegexNames(matcher)];
  if (matcher.includes(",")) return splitNameList(matcher);
  if (neverMatchesAsRegex(matcher)) return splitNameList(matcher);
  // Some part of the `|` list matches today, so the list stays one regex.
  const names = matcher.split("|");
  const ids = [...new Set(names.flatMap((name) => idsOf(name)))];
  if (ids.length === 0) return [translateRegexNames(matcher)];
  const others = names.filter((name) => idsOf(name).length === 0).map(translateRegexNames);
  return [[exactIdsRegex(ids), ...others].join("|")];
}

/** The names of a matcher that is a `|` list, inside `^(...)$` or not. */
function regexListNames(matcher: string): string[] | undefined {
  const inner = /^\^?(?:\((?:\?:)?([^()]*)\)|([^()]*?))\$?$/.exec(matcher);
  const list = inner?.[1] ?? inner?.[2];
  if (list === undefined || /[\\^$[\]{}+]/.test(list)) return undefined;
  return splitNames(list);
}

/** Whether a matcher names `Edit`, and it was translated. */
function hasTranslatedEdit(authored: string, dead: ReadonlySet<string>): boolean {
  return (
    !dead.has("Edit") && [...authored.matchAll(MATCHER_TOKEN_PATTERN)].some(([t]) => t === "Edit")
  );
}

function warnAboutDeadNames({
  authored,
  written,
  trigger,
  warn,
}: {
  authored: string;
  written: readonly string[];
  trigger: string;
  warn: (message: string) => void;
}): void {
  const dead = new Set<string>();
  const tagged = new Set<string>();
  for (const matcher of written) {
    // An empty alternative matches every tool, so nothing is missed.
    if (matcher.split("|").includes("")) continue;
    for (const match of matcher.matchAll(MATCHER_TOKEN_PATTERN)) {
      const [token] = match;
      if (!isMatcherName(token) || /[@/]$/.test(matcher.slice(0, match.index))) continue;
      if (isClaudeCodeToolName(token)) dead.add(token);
    }
    if (!REGEX_CHARACTER_PATTERN.test(matcher)) continue;
    for (const name of regexListNames(matcher) ?? []) if (isTagSelector(name)) tagged.add(name);
  }
  // The tools of `Edit` cover what a `MultiEdit` beside it is meant for.
  if (hasTranslatedEdit(authored, dead)) dead.delete("MultiEdit");
  const quote = (names: Iterable<string>) =>
    [...names].map((name) => quoteValueForWarning(name)).join(", ");
  if (UNSPLIT_COMMA_PATTERN.test(authored) && !NON_LIST_CHARACTER_PATTERN.test(authored)) {
    warn(
      `The matcher ${quoteValueForWarning(authored)} of a hook on Kiro's "${trigger}" trigger has a wildcard right after a comma, so Rulesync does not split it: Kiro reads it as one regular expression, in which the wildcard repeats the comma. If it is meant as a list, put a space after the comma.`,
    );
  }
  if (dead.size > 0) {
    warn(
      `The matcher ${quoteValueForWarning(authored)} of a hook on Kiro's "${trigger}" trigger names ${quote(dead)}, and Kiro has no tool with that name, so that name selects nothing. ` +
        'Use the name Kiro has for the tool, such as "invoke_sub_agent" for a subagent or "@server/tool" for an MCP tool.',
    );
  }
  if (tagged.size > 0) {
    warn(
      `The matcher ${quoteValueForWarning(authored)} of a hook on Kiro's "${trigger}" trigger holds ${quote(tagged)}, which Kiro does not read as a category or "@" selector inside a regular expression such as "a|b". ` +
        'The hook does not run for every tool meant there. Separate the names with commas ("a, b") instead: Rulesync then writes one hook for each, and a tool that two of them select (such as Kiro CLI\'s "code", which is in both "read" and "write") runs both.',
    );
  }
}

/**
 * The matchers to write for one hook in `.kiro/hooks/rulesync.json`, one entry
 * each. A matcher that can match today keeps its text, except that the Claude
 * Code tool names in it, which match nothing in Kiro, become Kiro tool IDs.
 */
export function toKiroMatchers({
  matcher,
  trigger,
  warn,
}: {
  matcher: string;
  trigger: string;
  warn?: (message: string) => void;
}): string[] {
  if (KIRO_NAME_REGEX_TRIGGERS.has(trigger)) {
    return [joinUnmatchableNameList({ matcher, eventName: trigger })];
  }
  if (!KIRO_TOOL_TRIGGERS.has(trigger)) return [matcher];
  const written = translateToolMatcher(matcher);
  if (warn) warnAboutDeadNames({ authored: matcher, written, trigger, warn });
  return written;
}

/**
 * Read a matcher back with Claude Code tool names. Only a matcher that the
 * next generate writes again with the same text is changed.
 */
export function fromKiroMatcher({
  matcher,
  trigger,
}: {
  matcher: string;
  trigger: string;
}): string {
  if (!KIRO_TOOL_TRIGGERS.has(trigger)) return matcher;
  const isSame = (candidate: string) => {
    const written = toKiroMatchers({ matcher: candidate, trigger });
    return written.length === 1 && written[0] === matcher;
  };

  const exact = /^\^(?:\(\?:([\w|]+)\)|(\w+))\$(?:\|(.+))?$/.exec(matcher);
  if (exact !== null) {
    const ids = (exact[1] ?? exact[2] ?? "").split("|");
    const names = Object.entries(CANONICAL_TO_KIRO_TOOL_IDS)
      .filter(([, toolIds]) => toolIds.every((id) => ids.includes(id)))
      .toSorted(([, a], [, b]) => ids.indexOf(a[0] ?? "") - ids.indexOf(b[0] ?? ""))
      .map(([name]) => name);
    const candidate = [...names, ...(exact[3] === undefined ? [] : [exact[3]])].join("|");
    if (names.length > 0 && isSame(candidate)) return candidate;
  }

  let candidate = matcher;
  for (const [name, ids] of Object.entries(CANONICAL_TO_KIRO_TOOL_IDS)) {
    if (ids.length > 1) candidate = candidate.split(`(?:${ids.join("|")})`).join(name);
  }
  candidate = candidate.replace(MATCHER_TOKEN_PATTERN, (token) => {
    const entry = Object.entries(CANONICAL_TO_KIRO_TOOL_IDS).find(
      ([, ids]) => ids.length === 1 && ids[0] === token,
    );
    return entry?.[0] ?? token;
  });
  // A regex of several IDs is left alone unless all of it can be read back.
  const isWhole = [...candidate.matchAll(MATCHER_TOKEN_PATTERN)].every(
    ([token]) => !TRANSLATED_IDS.has(token),
  );
  return candidate !== matcher && isWhole && isSame(candidate) ? candidate : matcher;
}

/**
 * The matchers to write for one hook of the deprecated agent-config format.
 * CLI 2.x takes one tool name, alias, `@` selector or wildcard there and no
 * regex, so a list with commas or `|` never matches.
 * @see https://kiro.dev/docs/cli/2x-reference/
 */
export function toKiroAgentConfigMatchers({
  matcher,
  eventName,
  warn,
}: {
  matcher: string;
  eventName: string;
  warn?: (message: string) => void;
}): string[] {
  if (!KIRO_AGENT_CONFIG_TOOL_EVENTS.has(eventName)) return [matcher];
  if (NON_LIST_CHARACTER_PATTERN.test(matcher) || matcher.includes(".*")) {
    warn?.(
      `The matcher ${quoteValueForWarning(matcher)} of a "${eventName}" hook is a regular expression, which the deprecated kiro agent config does not take, so the hook likely never runs. Use tool names separated by commas, or the kiro-cli target.`,
    );
    return [matcher];
  }
  const names = splitNames(matcher);
  const translated = [
    ...new Set(
      names.map((name) =>
        Object.hasOwn(CANONICAL_TO_KIRO_2X_TOOL_NAMES, name)
          ? (CANONICAL_TO_KIRO_2X_TOOL_NAMES[name] ?? name)
          : name,
      ),
    ),
  ];
  const aliased = new Map([
    ["fs_read", "read"],
    ["fs_write", "write"],
    ["execute_bash", "shell"],
    ["execute_cmd", "shell"],
  ]);
  const written = translated.filter(
    (name) =>
      (name === "*" || !translated.includes("*")) && !translated.includes(aliased.get(name) ?? ""),
  );
  const dead = written.filter(
    (name) => isClaudeCodeToolName(name) && !(name === "MultiEdit" && names.includes("Edit")),
  );
  if (dead.length > 0) {
    warn?.(
      `The matcher ${quoteValueForWarning(matcher)} of a "${eventName}" hook names ${dead.map((name) => quoteValueForWarning(name)).join(", ")}, and Kiro CLI 2.x has no tool with that name, so the hook does not run for it.`,
    );
  }
  // Text without a separator keeps its bytes unless it is a translated name.
  if (written.length === 0 || (!/[|,]/.test(matcher) && written[0] === matcher.trim())) {
    return [matcher];
  }
  return written;
}

export function fromKiroAgentConfigMatcher({
  matcher,
  eventName,
}: {
  matcher: string;
  eventName: string;
}): string {
  return KIRO_AGENT_CONFIG_TOOL_EVENTS.has(eventName) &&
    Object.hasOwn(KIRO_2X_TO_CANONICAL_MATCHER, matcher)
    ? (KIRO_2X_TO_CANONICAL_MATCHER[matcher] ?? matcher)
    : matcher;
}

/** Whether a Kiro tool hook with this matcher runs for the tool. */
function selectsTool({
  matcher,
  tool,
  readsRegex,
}: {
  matcher: string | undefined;
  tool: KiroTool;
  readsRegex: boolean;
}): boolean {
  if (matcher === undefined || matcher === "") return true;
  if (!readsRegex || !REGEX_CHARACTER_PATTERN.test(matcher)) {
    const glob = new RegExp(
      `^${matcher
        .replace(/[.+^${}()|[\]\\]/g, "\\$&")
        .replace(/\*+/g, ".*")
        .replaceAll("?", ".")}$`,
    );
    if ([tool.id, ...tool.tags].some((value) => glob.test(value))) return true;
    if (lookupOwn({ record: KIRO_TOOL_ID_ALIASES, key: matcher }) === tool.id) return true;
  }
  return readsRegex && (compileRegex(matcher)?.test(tool.id) ?? false);
}

/** Kiro's built-in tools, and an example of each tool the two matchers name. */
function sampleTools({
  matchers,
  categories,
}: {
  matchers: readonly [string | undefined, string | undefined];
  categories: Readonly<Record<string, readonly string[]>>;
}): KiroTool[] {
  const builtin: KiroTool[] = [
    ...[...new Set(Object.values(categories).flat())].map((id) => ({
      id,
      // A tool can be in two categories, as `code` is in `read` and `write`.
      tags: [
        ...Object.keys(categories).filter((category) => categories[category]?.includes(id)),
        "@builtin",
      ],
    })),
    ...UNTAGGED_TOOLS.map((id) => ({ id, tags: [] })),
    ...UNCATEGORIZED_TOOLS.map((id) => ({ id, tags: ["@builtin"] })),
  ];
  const named = matchers.flatMap((matcher, index): KiroTool[] => {
    if (!matcher || REGEX_CHARACTER_PATTERN.test(matcher)) return [];
    // A plain name also matches an MCP tool with that text in its ID.
    const other = matchers[1 - index] ?? "";
    const filler = /^[\w-]+$/.test(other) ? other : "tool";
    const [, server, tool] = /^@([^/]+)(?:\/(.+))?$/.exec(matcher) ?? [];
    if (server !== undefined) {
      if (server === "builtin" || server === "powers") return [];
      const name = tool ?? filler;
      const id = `mcp_${server === "mcp" ? "server" : server}_${name}`.toLowerCase();
      return [{ id, tags: ["@mcp", `@${server}`, `@${server}/${name}`] }];
    }
    const id = matcher.replace(/\.?[*?]/g, filler);
    const mcpServer = /^mcp_([^_]+)/.exec(id)?.[1];
    if (mcpServer !== undefined) return [{ id, tags: ["@mcp", `@${mcpServer}`] }];
    return builtin.some((entry) => entry.id === id) || Object.hasOwn(categories, id)
      ? []
      : [{ id, tags: [] }];
  });
  return [...builtin, ...named];
}

/** A hook as {@link settleDoubledHooks} compares it with the others. */
export type KiroMatchedHook<T> = {
  entry: T;
  trigger: string;
  matcher: string | undefined;
  /** What it runs, with everything else that changes how. */
  action: string;
  /** Whether `matcher` differs from what the author wrote. */
  rewritten: boolean;
};

/**
 * Splitting a list and translating names can make two hooks with one action
 * run for the same tool, where only one ran before. A rewritten hook equal to
 * another one is dropped, and other pairs that share a tool are warned about.
 */
export function settleDoubledHooks<T>({
  hooks,
  format,
  warn,
}: {
  hooks: readonly KiroMatchedHook<T>[];
  format: "standalone" | "agent-config";
  warn?: (message: string) => void;
}): T[] {
  const isAlike = (a: KiroMatchedHook<T>, b: KiroMatchedHook<T>) =>
    a !== b && a.trigger === b.trigger && a.action === b.action;
  const kept = hooks.filter(
    (hook, index) =>
      !hook.rewritten ||
      !hooks.some(
        (other, otherIndex) =>
          isAlike(hook, other) &&
          other.matcher === hook.matcher &&
          (!other.rewritten || otherIndex < index),
      ),
  );
  kept.forEach((hook, index) => {
    for (const other of kept.slice(index + 1)) {
      if (!isAlike(hook, other) || !(hook.rewritten || other.rewritten)) continue;
      const matchers = [hook.matcher, other.matcher] as const;
      const tool = sampleTools({
        matchers,
        categories: format === "standalone" ? KIRO_CATEGORY_TOOLS : KIRO_2X_CATEGORY_TOOLS,
      }).find((sample) =>
        matchers.every((matcher) =>
          selectsTool({ matcher, tool: sample, readsRegex: format === "standalone" }),
        ),
      );
      if (tool === undefined) continue;
      const [first, second] = matchers.map((matcher) => quoteValueForWarning(matcher ?? "*"));
      warn?.(
        `Two Kiro "${hook.trigger}" hooks with the same action, one for ${first} and one for ${second}, both run for a tool such as "${tool.id}", so the action runs twice there. Make one of the two narrower, or make sure that running twice does no harm.`,
      );
    }
  });
  return kept.map(({ entry }) => entry);
}
