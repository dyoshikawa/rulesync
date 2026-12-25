/**
 * A matcher Claude Code reads as exact names separated by `|` or `,`, with
 * optional spaces around them, rather than as a regular expression.
 *
 * @see https://code.claude.com/docs/en/hooks#matcher-patterns
 */
export const EXACT_NAMES_MATCHER_PATTERN = /^[A-Za-z0-9_\-, |]+$/;

/** One trimmed name in an exact-names matcher (it may have hyphens, or a space inside). */
const EXACT_NAME_PATTERN = /^[A-Za-z0-9_\- ]+$/;

/** The names of an exact-names matcher, or `undefined` when the matcher is a regular expression. */
export function exactMatcherNames(matcher: string): string[] | undefined {
  const names = matcher
    .split(/[|,]/)
    .map((name) => name.trim())
    .filter((name) => name !== "");
  // Test each trimmed name, so tabs or no-break spaces inside a list do not
  // make the matcher look like a regular expression.
  if (names.length === 0 || !names.every((name) => EXACT_NAME_PATTERN.test(name))) {
    return undefined;
  }
  return names;
}

/**
 * Writes an exact-names matcher (`Edit, Write`) as a plain alternation
 * (`Edit|Write`), for runtimes that test every matcher as a regular
 * expression. Any other matcher is returned as written.
 */
export function normalizeExactNamesMatcher(matcher: string): string {
  return exactMatcherNames(matcher)?.join("|") ?? matcher;
}

/**
 * Events whose matcher is tested against free text (a command line, a prompt)
 * or a file name rather than a name, so `rm, mv` may be meant literally. The
 * two capitalized names are native Kimi Code events.
 */
const FREE_TEXT_MATCHER_EVENTS: ReadonlySet<string> = new Set([
  "beforeSubmitPrompt",
  "UserPromptSubmit",
  "UserPromptQueued",
  "beforeShellExecution",
  "afterShellExecution",
  "fileChanged",
]);

/** A `|` alternative no name can match as a regular expression: it has a comma, or a space at an end. */
const UNMATCHABLE_ALTERNATIVE_PATTERN = /,|^\s|\s$/;

/**
 * Writes a list of exact names with a comma or a spaced `|` (`Edit, Write`,
 * `Edit | Write`) as `Edit|Write`, for a tool that reads such a matcher as a
 * regular expression, where the comma and the spaces are literal and the
 * matcher never matches.
 *
 * Every matcher the tool can already match is returned byte for byte, because
 * some tools tie the user's approval of a hook to its text (Codex, Reasonix).
 * That includes an empty alternative (`Edit|`), which matches every tool.
 * When only some alternatives matched (`Edit, Write|mcp__srv`), the joined ones
 * go in a group (`(?:Edit|Write)|mcp__srv`): tools such as Codex read a bare
 * `a|b` as exact names, so without it the guard would stop matching
 * `mcp__srv__tool`. The others stay outside, because fx looks for the names an
 * older fx gave MCP tools only among the plain alternatives at the top level.
 *
 * @see https://github.com/vercel-labs/fx/blob/v0.0.21/src/hooks/match.zig
 */
export function joinUnmatchableNameList({
  matcher,
  eventName,
}: {
  matcher: string;
  eventName: string;
}): string {
  if (FREE_TEXT_MATCHER_EVENTS.has(eventName)) return matcher;
  const names = exactMatcherNames(matcher);
  const alternatives = matcher.split("|");
  if (names === undefined || alternatives.includes("")) return matcher;
  // A single name with spaces around it is not a list; some tools trim it.
  if (alternatives.length === 1 && !matcher.includes(",")) return matcher;
  const isUnmatchable = (name: string) => UNMATCHABLE_ALTERNATIVE_PATTERN.test(name);
  if (!alternatives.some(isUnmatchable)) return matcher;
  if (alternatives.every(isUnmatchable)) return names.join("|");
  const parts = alternatives.flatMap((alternative) => {
    if (!isUnmatchable(alternative)) return [alternative];
    const group = exactMatcherNames(alternative);
    // A lone `,` names nothing, and an empty group would match every tool.
    return group === undefined ? [] : [`(?:${group.join("|")})`];
  });
  const joined = parts.join("|");
  return joined.includes("(") ? joined : `(?:${joined})`;
}

// Splits a matcher regex into escapes (`\S`, `\b`), character classes
// (`[A-Z]`) and whole names. A name is not part of a longer identifier (so
// `mcp__srv__Read` is untouched) but may follow an escape, as in `\bRead\b`.
// A `-` is part of the name, so the `Read` in `mcp__my-Read` is not one,
// unless a quantifier makes the `-` optional (`Read-?`).
// Escapes and classes are matched first so their letters are never names.
export const MATCHER_TOKEN_PATTERN =
  /\\.|\[(?:\\.|[^\]\\])*\]|(?<=^|[^\w\\-]|\\\w)[A-Za-z_]\w*(?:-(?![?*{])\w*)*/gs;

export function isMatcherName(token: string): boolean {
  return !token.startsWith("\\") && !token.startsWith("[");
}

/**
 * The distinct whole names in a matcher that start with a capital letter, for
 * adapters whose runtime tool names are all lowercase: after translation, such
 * a name has no runtime equivalent and can never match.
 */
export function capitalizedMatcherNames(matcher: string): string[] {
  const names = [...matcher.matchAll(MATCHER_TOKEN_PATTERN)]
    .map(([token]) => token)
    .filter((token) => isMatcherName(token) && /^[A-Z]/.test(token));
  return [...new Set(names)];
}

/**
 * Rewrites the whole tool names inside a hook `matcher` regex through `names`,
 * leaving escapes, character classes and unknown names as written. Used by
 * adapters whose runtime tool names differ from the canonical (Claude Code)
 * spelling.
 */
export function replaceMatcherNames(
  matcher: string,
  names: Readonly<Record<string, string>>,
): string {
  return matcher.replace(MATCHER_TOKEN_PATTERN, (token) =>
    isMatcherName(token) && Object.hasOwn(names, token) ? (names[token] ?? token) : token,
  );
}
