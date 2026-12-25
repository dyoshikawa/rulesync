import type { PermissionAction } from "../../types/permissions.js";
import { CATCH_ALL_PATTERN } from "./shell-command-categories.js";

/**
 * Translation between canonical `bash` globs and the `command` regular
 * expressions of Rovo Dev's `toolPermissions.bash.commands`.
 *
 * Rovo Dev matches a `command` against the whole of each subcommand: `pwd`
 * "matches only the pwd command", `ls.*` "matches ls with any arguments".
 * Which entry wins when several match is not documented.
 *
 * Earlier rulesync versions copied the canonical pattern as it was, and told
 * authors to write regular expressions for Rovo Dev. So a pattern written that
 * way keeps its meaning, and a `deny` or `ask` never matches less than the
 * plain copy did.
 *
 * @see https://support.atlassian.com/rovo/docs/use-tools-in-rovo-dev-cli/
 */
export type RovodevBashCommand = {
  command: string;
  permission: PermissionAction;
};

/** A canonical glob ending in this also matches the command without arguments. */
const OPTIONAL_ARGUMENTS_GLOB = " *";

function escapeRegex(text: string): string {
  return text.replace(/[\\^$.|?*+()[\]{}]/g, "\\$&");
}

/**
 * The anchored regular expression a canonical glob stands for. A restriction
 * also matches across line breaks, which `.` does not, so that a multi-line
 * argument is no way around it.
 *
 * Each run of wildcards becomes its `?`s and one `*`: adjacent `[\s\S]*` name
 * nothing more and make a backtracking engine try every split between them.
 */
function globToCommandRegex({
  glob,
  permission,
}: {
  glob: string;
  permission: PermissionAction;
}): string {
  const any = permission === "allow" ? "." : "[\\s\\S]";
  const reduced = glob.replace(/[*?]{2,}/g, (run) =>
    run.includes("*") ? `${run.replaceAll("*", "")}*` : run,
  );
  const hasOptionalArguments = reduced.endsWith(OPTIONAL_ARGUMENTS_GLOB) && reduced.trim() !== "*";
  const body = hasOptionalArguments ? reduced.slice(0, -OPTIONAL_ARGUMENTS_GLOB.length) : reduced;
  const source = [...body]
    .map((character) => {
      if (character === "*") return `${any}*`;
      if (character === "?") return any;
      return escapeRegex(character);
    })
    .join("");
  return `^${source}${hasOptionalArguments ? `( ${any}*)?` : ""}$`;
}

/**
 * Whether a pattern can be a regular expression at all: a quantifier needs
 * something to repeat, which globs such as `*foo` and `**` do not have, while
 * an escaped or bracketed character is something to repeat itself. Not asked
 * of `RegExp`, whose dialect (no `(?i)`) need not be Rovo Dev's.
 */
function canBeRegex(pattern: string): boolean {
  const withoutLiterals = pattern.replace(/\\[\s\S]|\[\^?\]?(?:\\[\s\S]|[^\]\\])*\]/g, "x");
  return !/^[*+?]|[*+?]\*/.test(withoutLiterals);
}

/**
 * Whether a pattern reads as a regular expression rather than as a glob. Only
 * asked for an `allow`, which then stays as authored instead of turning into
 * a glob that grants something else.
 */
function looksLikeRegex(pattern: string): boolean {
  return canBeRegex(pattern) && /^\^|\$$|\.[*+]|[\\|()[\]]/.test(pattern);
}

/** Whether a pattern has no glob and no regular expression syntax: both readings are the same. */
function hasNoSyntax(pattern: string): boolean {
  return !/[\\^$.|?*+()[\]{}]/.test(pattern);
}

/** Every `command` one canonical rule needs, without the restatement below. */
function toCommands({
  pattern,
  permission,
}: {
  pattern: string;
  permission: PermissionAction;
}): string[] {
  if (hasNoSyntax(pattern)) {
    return [pattern];
  }
  const converted = globToCommandRegex({ glob: pattern, permission });
  if (permission === "allow") {
    return [looksLikeRegex(pattern) ? pattern : converted];
  }
  if (!canBeRegex(pattern)) {
    return [converted];
  }
  // An anchored pattern is no glob of a shell command, and one whose only
  // syntax is `.` matches all that its glob reading does. With a `.*` it does
  // not: `.` stops at a line break.
  if (pattern.startsWith("^") || !/[\\^$|?*+()[\]{}]/.test(pattern)) {
    return [pattern];
  }
  // `rm *` as a regular expression is `rm` and spaces, which the glob covers.
  if (/^[^\\^$.|?*+()[\]{}]+ \*$/.test(pattern)) {
    return [converted];
  }
  return [converted, pattern];
}

/**
 * The text every command a `command` expression matches starts with, as far as
 * it can be told cheaply; `""` when it cannot.
 */
function literalPrefix(command: string): string {
  if (command.includes("|")) {
    return "";
  }
  const source = command.replace(/^\^/, "");
  let prefix = "";
  for (let index = 0; index < source.length; index++) {
    const character = source[index] ?? "";
    if (character === "\\" && /[^\w\s]/.test(source[index + 1] ?? "")) {
      index += 1;
      prefix += source[index];
    } else if (/[*?+{]/.test(character)) {
      // A quantifier makes the character before it optional.
      return prefix.slice(0, -1);
    } else if (/[\\^$.()[\]}]/.test(character)) {
      return prefix;
    } else {
      prefix += character;
    }
  }
  return prefix;
}

function mayOverlap(a: RovodevBashCommand, b: RovodevBashCommand): boolean {
  const [first, second] = [literalPrefix(a.command), literalPrefix(b.command)];
  return first.startsWith(second) || second.startsWith(first);
}

/**
 * Convert the canonical `bash` patterns (all but the catch-all) into
 * `bash.commands`. The list goes from `deny` over `ask` to `allow`, and a
 * restriction that shares commands with a looser rule is written once more
 * behind it: the order in which Rovo Dev decides is undocumented, and this
 * way the stricter rule holds whether the first or the last match wins.
 */
export function toRovodevBashCommands(
  rules: readonly (readonly [pattern: string, permission: PermissionAction])[],
): RovodevBashCommand[] {
  const commandsOf = (action: PermissionAction): RovodevBashCommand[] =>
    rules
      .filter(([, permission]) => permission === action)
      .flatMap(([pattern, permission]) =>
        toCommands({ pattern, permission }).map((command) => ({ command, permission })),
      );
  const [deny, ask, allow] = [commandsOf("deny"), commandsOf("ask"), commandsOf("allow")];
  const restate = (
    restrictions: RovodevBashCommand[],
    looser: RovodevBashCommand[],
  ): RovodevBashCommand[] =>
    restrictions
      .filter((restriction) => looser.some((rule) => mayOverlap(restriction, rule)))
      .map((restriction) => ({ ...restriction }));
  return [...deny, ...ask, ...allow, ...restate(ask, allow), ...restate(deny, [...ask, ...allow])];
}

/**
 * The canonical pattern of a `bash.commands` entry: the glob it was converted
 * from, or the expression itself. The glob is returned only when generating it
 * writes the entry again (a restriction possibly beside a second one), so a
 * hand-written expression never comes back as another: `^cat a\|b$` is not
 * `cat a|b`, which would be copied as an alternation.
 */
export function fromRovodevBashCommand({ command, permission }: RovodevBashCommand): string {
  const anchored = command.match(/^\^([\s\S]*?)(\( (?:\.|\[\\s\\S\])\*\)\?)?\$$/);
  if (!anchored) {
    return command;
  }
  const read =
    (anchored[1] ?? "").replace(
      /\[\\s\\S\]\*|\.\*|\[\\s\\S\]|\.|\\([\s\S])/g,
      (token, escaped: string | undefined) => escaped ?? (token.endsWith("*") ? "*" : "?"),
    ) + (anchored[2] === undefined ? "" : OPTIONAL_ARGUMENTS_GLOB);
  // The canonical catch-all is `bash.default`; `**` is the pattern that says the
  // same. An allow of everything is not handed to the other tools as a glob.
  const glob = read === CATCH_ALL_PATTERN && permission !== "allow" ? "**" : read;
  if (glob === CATCH_ALL_PATTERN) {
    return command;
  }
  const written = toCommands({ pattern: glob, permission });
  // A pattern without any syntax is written without the anchors, which Rovo
  // Dev's whole-command match implies. One with syntax can change its meaning
  // without them: `^|b $` is no `|b `.
  const isPlain = hasNoSyntax(glob) && command === `^${glob}$`;
  const isWritten = permission === "allow" ? written[0] === command : written.includes(command);
  return isPlain || isWritten ? glob : command;
}
