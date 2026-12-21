// cspell:ignore coproc redirections getopt uutils askpass -- the bash coproc keyword, shell redirections, getopt_long, uutils coreutils and sudo --askpass
import { join } from "node:path";

import {
  AMP_PERMISSIONS_PLUGIN_FILE_NAME,
  AMP_PLUGINS_GLOBAL_DIR,
  AMP_PLUGINS_PROJECT_DIR,
} from "../../constants/amp-paths.js";
import type { ValidationResult } from "../../types/ai-file.js";
import { ToolFile } from "../../types/tool-file.js";
import { formatError } from "../../utils/error.js";
import type { Logger } from "../../utils/logger.js";
import { isPlainObject } from "../../utils/type-guards.js";

/**
 * One rule of the generated Amp permissions plugin. Rules are evaluated
 * first-match-wins, in the order they are emitted.
 *
 * - `tool` — an Amp tool name, where `*` matches any run of characters. A rule
 *   whose tool is `Bash` or `shell_command` (any case) matches every shell
 *   command call, whichever of the two names the running Amp uses.
 * - `matches` — per-argument patterns, all of which must match. The `cmd` key
 *   matches the shell command line of a shell tool call; any other key matches
 *   the string argument of that name.
 * - `message` — the text returned to the agent when a `reject` rule fires.
 * - `regex` — set only on rules authored in the `amp` override: their tool and
 *   patterns may be `/regex/`. Every other pattern, including any pattern
 *   generated from the canonical rules, is a `*` glob, so a canonical
 *   `"/etc/"` stays a literal path glob.
 */
export type AmpPluginRule = {
  tool: string;
  action: "allow" | "ask" | "reject";
  matches?: Record<string, string[]>;
  message?: string;
  regex?: true;
};

/** Tool names (lowercased) that stand for "any shell command call". */
export const AMP_SHELL_TOOL_NAMES: ReadonlySet<string> = new Set(["bash", "shell_command"]);

/** Whether an authored pattern is a `/…/` regular expression rather than a glob. */
export function isRegexPattern(pattern: string): boolean {
  return pattern.length > 2 && pattern.startsWith("/") && pattern.endsWith("/");
}

/**
 * Whether `pattern` is usable in the generated plugin. When regular
 * expressions are allowed, a `/.../` pattern is one and must compile; any
 * other string is a `*` glob and is always valid.
 */
function isUsablePattern(pattern: string, regex: boolean): boolean {
  if (!regex || !isRegexPattern(pattern)) return true;
  try {
    new RegExp(pattern.slice(1, -1));
    return true;
  } catch {
    return false;
  }
}

/**
 * The outcome of converting one entry: the rule to emit (absent when the entry
 * is skipped) and the warnings to report about it.
 */
export type AmpPluginRuleConversion = {
  rule?: AmpPluginRule;
  warnings: string[];
};

function toStringList(value: unknown): string[] | undefined {
  const patterns = typeof value === "string" ? [value] : value;
  if (!Array.isArray(patterns) || patterns.length === 0) return undefined;
  return patterns.every((pattern): pattern is string => typeof pattern === "string")
    ? patterns
    : undefined;
}

/**
 * Normalize an entry's `matches` into lists of patterns. For a restrictive
 * rule an unusable matcher is dropped (with a warning pushed onto `warnings`)
 * and an invalid regular expression throws; for an `allow` rule either one
 * yields a `skipReason` instead.
 */
function normalizeMatches({
  matches,
  restrictive,
  warnings,
  invalidRegex,
  regex,
}: {
  matches: unknown;
  restrictive: boolean;
  regex: boolean;
  warnings: string[];
  invalidRegex: (pattern: string) => Error;
}): { matches?: Record<string, string[]>; skipReason?: string } {
  if (matches === undefined) return {};
  if (!isPlainObject(matches)) {
    if (!restrictive) return { skipReason: '"matches" is not an object' };
    warnings.push('"matches" is not an object, so the rule applies to every call of the tool');
    return {};
  }
  const normalized: Record<string, string[]> = {};
  for (const [key, value] of Object.entries(matches)) {
    const patterns = toStringList(value);
    if (patterns === undefined) {
      const reason = `the "${key}" matcher is not a string or a list of strings`;
      if (!restrictive) return { skipReason: reason };
      warnings.push(`${reason}, so it is left out and the rule matches more calls`);
      continue;
    }
    const invalid = patterns.find((pattern) => !isUsablePattern(pattern, regex));
    if (invalid !== undefined) {
      if (!restrictive) {
        return { skipReason: `the "${key}" pattern ${JSON.stringify(invalid)} does not compile` };
      }
      throw invalidRegex(invalid);
    }
    normalized[key] = patterns;
  }
  return Object.keys(normalized).length > 0 ? { matches: normalized } : {};
}

/**
 * Convert one legacy `amp.permissions`-shaped entry (as authored in the `amp`
 * override or generated from the canonical rules) into a plugin rule.
 *
 * Shapes the plugin cannot express exactly are handled fail-closed, so a
 * restriction is never lost: a `reject`/`ask` rule is widened (its `context`
 * is dropped, an unusable matcher is dropped, `delegate` becomes `ask`), while
 * an `allow` rule is skipped instead of widened. A regular expression in a
 * `reject`/`ask` rule that does not compile throws, failing the generate.
 *
 * `regex` is true only for entries authored in the `amp` override; for
 * canonical entries every pattern is a glob, so they never throw.
 */
export function toAmpPluginRule({
  entry,
  regex,
}: {
  entry: Record<string, unknown>;
  regex: boolean;
}): AmpPluginRuleConversion {
  const { tool, matches, message, context } = entry;
  const warnings: string[] = [];
  if (typeof tool !== "string") return { warnings: ["it has no tool name, so it is skipped"] };

  let action = entry.action;
  if (action === "delegate") {
    action = "ask";
    warnings.push('the "delegate" action has no plugin equivalent, so it is enforced as "ask"');
  }
  if (action !== "allow" && action !== "ask" && action !== "reject") {
    return {
      warnings: [
        `the action ${JSON.stringify(action)} is not allow, ask or reject, so it is skipped`,
      ],
    };
  }
  const restrictive = action !== "allow";
  const skip = (reason: string): AmpPluginRuleConversion => ({
    warnings: [...warnings, `${reason}, so the "allow" rule is skipped`],
  });
  const invalidRegex = (pattern: string): Error =>
    new Error(
      `The Amp permission rule ${formatEntry(entry)} has the regular expression ${JSON.stringify(pattern)}, which does not compile. Fix or remove it in .rulesync/permissions.jsonc.`,
    );

  if (context !== undefined) {
    if (!restrictive) return skip('a plugin cannot tell "context" apart');
    warnings.push(`a plugin cannot tell "context" apart, so the rule applies in every context`);
  }
  if (!isUsablePattern(tool, regex)) {
    if (!restrictive) return skip(`the tool pattern ${JSON.stringify(tool)} does not compile`);
    throw invalidRegex(tool);
  }

  const rule: AmpPluginRule = { tool, action };
  const normalized = normalizeMatches({ matches, restrictive, warnings, invalidRegex, regex });
  if (normalized.skipReason !== undefined) return skip(normalized.skipReason);
  if (normalized.matches !== undefined) rule.matches = normalized.matches;
  if (action === "reject" && typeof message === "string") rule.message = message;
  if (regex) rule.regex = true;
  return { rule, warnings };
}

/**
 * The fixed matcher and `tool.call` handler of the generated plugin. It is
 * plain source text (no `${...}` and no backtick, which `\x60` stands for), so
 * it can sit in this raw template unchanged.
 *
 * - Rules are emitted every `reject` first, then every `ask`, then every
 *   `allow`, and the first rule that matches decides.
 * - Patterns are compiled once, when the plugin loads. A rule whose pattern
 *   fails to compile matches every call when it is `reject`/`ask` and none
 *   when it is `allow`, so one bad pattern cannot stop the plugin loading.
 * - A `reject`/`ask` rule on `cmd` is tested against the whole command line
 *   and every command chained or nested in it (split on `;`, `&`, `|`,
 *   newlines, parentheses and backticks, so `&&`, `||` and `$(...)` too), as
 *   the earlier plugin did, including those forms with the leading keywords,
 *   wrapper names and `VAR=value` words removed as plain words
 *   (`sudo -u root rm` also gives `-u root rm`). Each command is also tested
 *   with its quotes and backslashes removed (`'rm'`, `"rm"`, `\rm`), its lines
 *   joined at a backslash-newline, its runs of blanks read as one space, as
 *   the words the shell splits it into (a quoted or escaped blank stays inside
 *   its word, so `sudo -p 'a b' rm` and `env 'A=a b' rm` are read past the
 *   value; words are split on a space, a tab or a newline only, and in that
 *   reading a redirection between a wrapper's options is passed over, `env`
 *   and `sudo` take any word with a `=` as an assignment, and the value of
 *   `env -S` is read with its blanks), and with every leading word that only
 *   runs the command after it removed:
 *   shell keywords, `{`, `!`, `function NAME`, `coproc`, `VAR=value`
 *   assignments (also `VAR='a b'`), redirections (`2>/dev/null`, `>x`), and
 *   the wrappers `time`, `exec`, `command`, `builtin`, `nohup`, `sudo` and
 *   `env` (also by path, as `/usr/bin/env`) together with their options
 *   (`sudo -u root`, `env -i`; `env -S` reads its value as the command line,
 *   with `\_` and `\t` splitting words). A long option of `sudo`, `env` or
 *   `time` may be abbreviated the way `getopt_long` reads it (`env --ch dir`,
 *   `sudo --us root`, `env --split='rm -rf /'`): it takes a value when every
 *   long option it could stand for does. That reading is added to the one
 *   without abbreviations (the word after the option is the command), never
 *   swapped for it. One more reading is added to all of these: the line
 *   split only where the shell splits it (not on a separator inside quotes
 *   or a comment, so `true; sudo -p 'a;b' rm`; also inside a `$( ... )` or
 *   backticks in double quotes), with a command substitution read as its
 *   own command and as one word of the command around it
 *   (`sudo -u $(whoami) -- rm`), each command read as its words with an
 *   `&>` attached to a word read as a redirection (`sudo -u&>x root rm`), a
 *   word with a `=` after `--` or the first assignment that ends `env`'s
 *   options read as an assignment (`env -- -a=b rm`, `env A=1 -x=1 rm`), and
 *   the wrappers `nice`, `timeout` (with its duration), `doas`, `stdbuf`,
 *   `setsid` and `ionice` unwrapped too; in that reading the command as it
 *   stood before a wrapper was removed is a form as well, also with the
 *   wrapper's directory removed, so a rule on a wrapper still sees it behind
 *   another one (`nice /usr/bin/setsid -w x` gives `setsid -w x`): always
 *   before the first `stdbuf`, `setsid` or `ionice`, and before at most eight
 *   other wrappers of the command, so a long run of nested wrappers does not
 *   give a form per wrapper; when such a form is longer than the limit below,
 *   the wrapper's name followed by the command the reading ends with is
 *   tested instead (`setsid x`), and the form from the first `stdbuf`,
 *   `setsid` or `ionice` on is kept as well, as the reading before those
 *   were unwrapped ended there (it then counts as too long to check).
 *   The command's own name is also tested
 *   without its directory (`/bin/rm` as `rm`) and without a redirection glued
 *   to it (`rm>x`), and a leading brace expansion is read as its words
 *   (`{rm,-rf,/}` as `rm -rf /`). So
 *   `true && rm -rf /`, `if x; then rm -rf /; fi` and
 *   `sudo -u root 'rm' -rf /` still hit a `rm *` rule. Every extra form only
 *   adds candidates for `reject`/`ask` rules, which come before every
 *   `allow`; an `allow` rule is tested against the whole line only.
 * - Known gaps: an abbreviated long option is read only from the option lists
 *   below (GNU and uutils `env`, `sudo`, GNU `time`, `nice`, `timeout` and
 *   `stdbuf`, and util-linux `setsid` and `ionice`),
 *   and one that could also be an option without a value (`sudo --pr`, which
 *   `getopt_long` rejects as ambiguous) is read as one without a value; the
 *   quote-aware split does not know here-documents or double quotes nested
 *   in a `${ ... }` inside double quotes (`"${x:-"a;b"}"`); a `${VAR}`
 *   that `env -S` expands itself is not expanded; brace expansion is read
 *   only as a whole leading word without nested braces (not `r{m,}` or
 *   `{rm,{-rf,/}}`); and the docs list the shell forms a textual match cannot
 *   see through at all.
 * - A value longer than 10,000 characters is not tested (bounding the cost of
 *   a slow regular expression): it counts as a match for a `reject`/`ask` rule
 *   and as no match for an `allow` rule. The refusal (or the ask dialog) then
 *   says that the value was too long to check instead of quoting the rule. A
 *   command line that long is tested only as a whole; a shorter one gives a
 *   number of forms that grows with the commands nested in it (a run of
 *   nested wrappers adds at most a fixed number of forms, each no longer than
 *   the limit but the one kept from the first `stdbuf`, `setsid` or `ionice`
 *   on), worked out once per call and shared by every rule.
 * - A rule whose pattern failed to compile, or an error while matching, counts
 *   as a match for a `reject`/`ask` rule and as no match for an `allow` rule
 *   (fail-closed), and the refusal says the rule could not be checked. A
 *   broken `reject`/`ask` rule therefore refuses every call of every tool
 *   until the file is regenerated; generate validates every `/regex/` first,
 *   so this only happens to a plugin edited by hand or a runtime whose regular
 *   expressions differ from Node's. Any other error while handling a call
 *   refuses that call.
 */
const PLUGIN_RUNTIME = String.raw`type CompiledRule = {
  rule: Rule;
  // Set when a pattern failed to compile: the rule then matches every call
  // when it is reject/ask and none when it is allow.
  broken: boolean;
  tool: RegExp;
  matchers: Array<[string, RegExp[]]>;
};

// One tool call being checked. The command forms reject/ask rules test are
// worked out once, on first use, and shared by every rule.
type Call = {
  event: ToolCall;
  shell: ShellCommand | null;
  commandForms: string[] | null;
};

const SHELL_TOOLS = new Set(["bash", "shell_command"]);

// Longest value tested against a pattern, to bound the cost of a slow regular
// expression. A longer value counts as a match for a reject/ask rule.
const MAX_VALUE_LENGTH = 10000;

// Split points of a shell command line: ; & | newlines, parentheses and
// backticks, which also covers &&, || and $(...).
const SEPARATORS = /[;&|\n\r()\x60]/;

// The same without the carriage return, which the shell reads as part of a
// word: the split points of the reading wordForm is given.
const SHELL_SEPARATORS = /[;&|\n()\x60]/;

// The leading words the earlier plugin removed as plain words: shell keywords,
// grouping, negation, wrapper names and variable assignments, so
// "sudo -u root rm" gave "-u root rm". Those forms are still tested, so a rule
// written against them matches as before.
const PLAIN_PREFIX =
  /(?:if|then|do|else|elif|while|until|\{|!|time|exec|command|builtin|nohup|sudo|env|[A-Za-z_][A-Za-z0-9_]*=\S*)\s+/y;

// Leading words that run the command after them: shell keywords, grouping,
// negation, "function NAME", "coproc [NAME]" and variable assignments, whose
// value may be quoted ("VAR='a b'").
const PREFIX =
  /(?:if|then|do|else|elif|while|until|\{|!|function\s+[^\s(){}]+|coproc(?:\s+[A-Za-z_][A-Za-z0-9_]*(?=\s+\{))?|[A-Za-z_][A-Za-z0-9_]*=(?:'[^']*'|"(?:[^"\\]|\\.)*"|\\.|[^\s'"\\])*)\s+/y;

// A leading redirection: "2>/dev/null", ">x", "> x", "<in", "2>&1".
const REDIRECT = /(?:[0-9]+|&)?(?:>>|>&|>\||<<<|<<|<&|<>|>|<)(?:\S+|\s+\S+)?\s+/y;

// Wrappers that run the command after their options, each with the options
// that take the next word as their value ("sudo -u root rm" runs "rm"). This
// is the table the earlier plugin read with, kept as it was so that reading
// gives the same forms as before.
const WRAPPER_VALUE_OPTIONS: Record<string, string[]> = {
  time: ["-f", "-o", "--format", "--output"],
  exec: ["-a"],
  command: [],
  builtin: [],
  nohup: [],
  sudo: [
    "-a", "-C", "-c", "-D", "-g", "-h", "-p", "-R", "-r", "-T", "-t", "-U", "-u",
    "--auth-type", "--chdir", "--chroot", "--close-from", "--command-timeout", "--group",
    "--host", "--login-class", "--other-user", "--prompt", "--role", "--type", "--user",
  ],
  env: [
    "-a", "-C", "-f", "-L", "-P", "-U", "-u",
    "--argv0", "--chdir", "--env0-from", "--file", "--quoting-style", "--unset",
  ],
  // Read only through SHELL_WRAPPER, in the reading shellForms gives; the
  // earlier readings never match these names (coreutils nice.c, timeout.c and
  // stdbuf.c, OpenBSD doas.c and OpenDoas, util-linux setsid.c and ionice.c).
  nice: ["-n", "--adjustment"],
  timeout: ["-k", "-s", "--kill-after", "--signal"],
  doas: ["-a", "-C", "-u"],
  stdbuf: ["-e", "-i", "-o", "--error", "--input", "--output"],
  setsid: [],
  ionice: ["-c", "-n", "-P", "-p", "-u", "--class", "--classdata", "--pgid", "--pid", "--uid"],
};

// The words a wrapper takes after its options and before the command:
// "timeout 5 rm" runs "rm" after the duration.
const WRAPPER_OPERANDS: Record<string, number> = { timeout: 1 };

// Options that take a value which the earlier plugin did not list. They are
// read only where a reading is added (with abbreviations, and in the words
// wordForm gives): the earlier reading takes the word after them as the
// command, and still does. GNU time's long name for "-o" is "--output-file"
// (time 1.9, src/time.c); "--output" is its abbreviation.
const WRAPPER_ADDED_VALUE_OPTIONS: Record<string, string[]> = {
  time: ["--output-file"],
};

// Wrapper options whose value is the command line itself
// ("env -S 'rm -rf /'").
const WRAPPER_COMMAND_OPTIONS: Record<string, string[]> = {
  env: ["-S", "--split-string"],
};

// The wrappers' other long options, which take no value in the next word.
// They are listed only to read an abbreviated long option: "--us" stands for
// "--user" because no other long option of sudo starts with it, while "--pr"
// could be "--prompt" or "--preserve-env" and "--login" is an option itself.
const WRAPPER_FLAG_OPTIONS: Record<string, string[]> = {
  time: ["--append", "--help", "--portability", "--quiet", "--verbose", "--version"],
  sudo: [
    "--askpass", "--background", "--bell", "--edit", "--help", "--list", "--login",
    "--no-update", "--non-interactive", "--preserve-env", "--preserve-groups",
    "--remove-timestamp", "--reset-timestamp", "--set-home", "--shell", "--stdin",
    "--validate", "--version",
  ],
  env: [
    "--block-signal", "--debug", "--default-signal", "--help", "--ignore-environment",
    "--ignore-signal", "--list-signal-handling", "--null", "--version",
  ],
  nice: ["--help", "--version"],
  timeout: ["--foreground", "--help", "--preserve-status", "--verbose", "--version"],
  stdbuf: ["--help", "--version"],
  setsid: ["--ctty", "--fork", "--help", "--version", "--wait"],
  ionice: ["--help", "--ignore", "--version"],
};

// A long option somewhere in a command, the only place an abbreviation can be.
const LONG_OPTION = /--[A-Za-z]/;

// What stands for a blank inside one shell word ("a b" in quotes) in the form
// wordForm gives, and for a word that is empty (""): not a blank, so the word
// still reads as one word. A quoted "<" or ">" has its own stand-in, so it is
// not read as a redirection.
const WORD_BLANK = "\x00";
const WORD_LESS = "\x01";
const WORD_GREATER = "\x02";
const WORD_MARKS = /[\x00-\x02]/;

// A quoted part of a shell word, with its content. In $'...' a backslash
// escapes any character, so "\'" does not close the quote.
const SINGLE_QUOTED = /'([^']*)'/y;
const DOUBLE_QUOTED = /"((?:[^"\\]|\\[\s\S])*)"/y;
const ANSI_QUOTED = /'((?:[^'\\]|\\[\s\S])*)'/y;

// PREFIX for the words wordForm gives, which hold no quoting any more: an
// assignment is one word, whatever characters its value has.
const WORD_PREFIX =
  /(?:if|then|do|else|elif|while|until|\{|!|function\s+[^\s(){}]+|coproc(?:\s+[A-Za-z_][A-Za-z0-9_]*(?=\s+\{))?|[A-Za-z_][A-Za-z0-9_]*=\S*)\s+/y;

// A word env and sudo take as an assignment before the command: any word with
// a "=" that is not an option, whatever its name ("a.b=1", "1=2"; for env
// also "=x", which sudo takes as the command).
const WRAPPER_ASSIGNMENT = /(?!-)[^\s=]*=\S*\s+/y;

// The same once env's options have ended, at "--" or at its first assignment
// (GNU env reads options up to its first operand): env then takes any word
// with a "=" as an assignment, also one that starts with "-" ("env -- -a=b",
// "env A=1 -x=1").
const END_ASSIGNMENT = /[^\s=]*=\S*\s+/y;

// A "{name}" before a redirection, which names the variable that gets the
// file descriptor ("{fd}>x").
const DESCRIPTOR_NAME = /^\{[A-Za-z_][A-Za-z0-9_]*\}$/;

// A wrapper's name, also with a directory before it ("/usr/bin/env").
function wrapperPattern(names: string[]): RegExp {
  return new RegExp("(?:[^\\s<>]*\\/)?(" + names.join("|") + ")\\s+", "y");
}
const WRAPPER_NAMES = ["time", "exec", "command", "builtin", "nohup", "sudo", "env"];
const WRAPPER = wrapperPattern(WRAPPER_NAMES);

// WRAPPER with the wrappers only the reading shellForms gives unwraps.
const SHELL_WRAPPER = wrapperPattern(
  WRAPPER_NAMES.concat(["nice", "timeout", "doas", "stdbuf", "setsid", "ionice"]),
);

// The wrappers the shell reading took for the command itself before it
// unwrapped them, so the first of them in a command is always tested as
// written, as that reading tested it ("setsid sleep 9" of "nice setsid sleep 9").
const LATER_SHELL_WRAPPERS = new Set(["stdbuf", "setsid", "ionice"]);

// How many more forms as they stood before a wrapper was removed one command
// gives: enough for the wrappers a command is written with, while a long run
// of nested wrappers ("timeout 5 timeout 5 ...") does not give a form per
// wrapper, each nearly as long as the line.
const MAX_UNWRAPPED_FORMS = 8;

// One word and the blanks after it; blanks; a blank and the word after it.
const WORD = /(\S+)\s*/y;
const BLANKS = /\s*/y;
const NEXT_WORD = /\s+\S+/y;

// The command's name: a directory before it ("/bin/rm") and a redirection
// glued after it ("rm>x").
const COMMAND_WORD = /([^\s<>]*\/)?([^\s<>\/]+)([<>]\S*)?/y;

// A leading word that is one brace expansion without nested braces
// ("{rm,-rf,/}"), which bash runs as its comma-separated words. The items
// cannot contain a comma, so a word that is not one fails in linear time.
const BRACE_WORD = /\{([^\s{},]*(?:,[^\s{},]*)+)\}(?=\s|$)/y;

// Why a rule matched: its patterns, a value too long to test, or a rule that
// could not be evaluated. The last two count as a match for reject/ask only.
type Match = "pattern" | "too-long" | "unchecked";

function compile(pattern: string, regex: boolean): RegExp {
  if (regex && pattern.length > 2 && pattern.startsWith("/") && pattern.endsWith("/")) {
    return new RegExp(pattern.slice(1, -1));
  }
  const source = pattern
    .split("*")
    .map((part) => part.replace(/[.*+?^$()|{}[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp("^" + source + "$", "s");
}

const NEVER = /$^/;

const COMPILED: CompiledRule[] = RULES.map((rule) => {
  const regex = rule.regex === true;
  try {
    return {
      rule,
      broken: false,
      tool: compile(rule.tool, regex),
      matchers: Object.entries(rule.matches ?? {}).map(
        ([key, patterns]): [string, RegExp[]] => [
          key,
          patterns.map((pattern) => compile(pattern, regex)),
        ],
      ),
    };
  } catch {
    return { rule, broken: true, tool: NEVER, matchers: [] };
  }
});

// A match of a sticky pattern starting exactly at index, or null.
function matchAt(pattern: RegExp, text: string, index: number): RegExpExecArray | null {
  pattern.lastIndex = index;
  return pattern.exec(text);
}

function skipBlanks(text: string, index: number): number {
  BLANKS.lastIndex = index;
  BLANKS.exec(text);
  return BLANKS.lastIndex;
}

// What follows a wrapper option: nothing more of its own ("flag"), its value
// in the next word ("value"), or the command line itself ("command", starting
// at offset start of the option when text is attached to it). A cluster of
// short options is read up to its first letter that takes a value: "-Eu root"
// has its value next, "-u0" has it attached.
type OptionKind = { kind: "flag" | "value" } | { kind: "command"; start: number };

// The long options of one wrapper by what follows them. flag is null when
// abbreviated names are not read, and a name is then only what it spells.
type WrapperOptions = { value: string[]; command: string[]; flag: string[] | null };

// What a long option name takes. A name that is not an option itself is read
// as an abbreviation when flag is given, as getopt_long does: it stands for
// the long options that start with it, and takes a value (or is the command
// line) only when every one of them does. Any other name, and so one that
// could also be an option without a value, takes none.
function longOptionKind(name: string, options: WrapperOptions): "flag" | "value" | "command" {
  if (options.command.includes(name)) return "command";
  if (options.value.includes(name)) return "value";
  if (options.flag === null || name.length < 3 || options.flag.includes(name)) return "flag";
  let kind: "flag" | "value" | "command" | null = null;
  const kinds: Array<[string[], "flag" | "value" | "command"]> = [
    [options.command, "command"],
    [options.value, "value"],
    [options.flag, "flag"],
  ];
  for (const [known, knownKind] of kinds) {
    if (!known.some((option) => option.startsWith(name))) continue;
    if (kind !== null) return "flag";
    kind = knownKind;
  }
  return kind ?? "flag";
}

function readOption(option: string, options: WrapperOptions): OptionKind {
  if (option.startsWith("--")) {
    const equals = option.indexOf("=");
    const name = equals === -1 ? option : option.slice(0, equals);
    const kind = longOptionKind(name, options);
    if (kind === "command") {
      return { kind: "command", start: equals === -1 ? option.length : equals + 1 };
    }
    return { kind: equals === -1 && kind === "value" ? "value" : "flag" };
  }
  const valueOptions = options.value;
  const commandOptions = options.command;
  for (let index = 1; index < option.length; index += 1) {
    const letter = "-" + option[index];
    if (commandOptions.includes(letter)) return { kind: "command", start: index + 1 };
    if (valueOptions.includes(letter)) {
      return { kind: index === option.length - 1 ? "value" : "flag" };
    }
  }
  return { kind: "flag" };
}

// How a form is read.
// - abbreviations: an abbreviated long option ("--us" for "--user") is read
//   as the option it stands for.
// - words: the form is what wordForm gives, so a redirection between a
//   wrapper's options is passed over ("sudo -u >x root rm") and env and sudo
//   take assignment words.
// - shell: the reading shellForms gives (words is set too): the wrappers of
//   SHELL_WRAPPER are unwrapped, with the operands of WRAPPER_OPERANDS, and
//   after the "--" that ends env's options (and, when firstAssignment is
//   set, after its first assignment, which ends them too), a word with a "="
//   is an assignment even when it starts with "-". firstAssignment is read
//   only in the shell reading.
type Reading = {
  abbreviations: boolean;
  words: boolean;
  shell: boolean;
  firstAssignment?: boolean;
};

// Where the command a wrapper runs starts in text, reading from index (just
// past the wrapper's name): past its leading options, their values and a
// "--" (end is set then), and past the operands WRAPPER_OPERANDS lists for it
// in the shell reading. command is set when an option's value is the command
// line itself ("env -S 'rm -rf /'"), which then starts at that value.
function skipWrapperOptions(
  text: string,
  index: number,
  wrapper: string,
  reading: Reading,
): { index: number; command: boolean; end: boolean } {
  const { abbreviations, words } = reading;
  const added = abbreviations || words ? (WRAPPER_ADDED_VALUE_OPTIONS[wrapper] ?? []) : [];
  const options: WrapperOptions = {
    value: (WRAPPER_VALUE_OPTIONS[wrapper] ?? []).concat(added),
    command: WRAPPER_COMMAND_OPTIONS[wrapper] ?? [],
    flag: abbreviations ? (WRAPPER_FLAG_OPTIONS[wrapper] ?? []) : null,
  };
  // The words still to pass over before the command once the options end.
  let operands = reading.shell ? (WRAPPER_OPERANDS[wrapper] ?? 0) : 0;
  let current = index;
  // Whether the options have ended: at an operand, or at "--" (end).
  let operand = false;
  let end = false;
  // Whether the option just read still waits for its value in the next word.
  let value = false;
  for (;;) {
    const redirect = words ? matchAt(REDIRECT, text, current) : null;
    if (redirect !== null) {
      current += redirect[0].length;
      continue;
    }
    if (value) {
      const valueWord = matchAt(WORD, text, current);
      if (valueWord !== null) current += valueWord[0].length;
      value = false;
      continue;
    }
    const word = matchAt(WORD, text, current);
    const option = word?.[1];
    if (word === null || option === undefined || operand || end || !option.startsWith("-")) {
      if (word === null || operands === 0) return { index: current, command: false, end };
      operands -= 1;
      operand = true;
      current += word[0].length;
      continue;
    }
    const next = current + word[0].length;
    if (option === "--") {
      end = true;
      current = next;
      if (operands === 0) return { index: current, command: false, end };
      continue;
    }
    const read = readOption(option, options);
    if (read.kind === "command") {
      return {
        index: read.start < option.length ? current + read.start : next,
        command: true,
        end: false,
      };
    }
    current = next;
    value = read.kind === "value";
  }
}

// A command with every leading word that only runs the command after it
// removed (keywords, assignments, redirections, wrappers with their options),
// and that command again with its name read without a directory and without a
// redirection glued to it. The value of "env -S" is read as the command line
// once, with "\_" and "\t" splitting words and the quotes and backslashes
// removed. When the command starts with a brace expansion ("{rm,-rf,/}"), its
// expanded words are read the same way, once (braces is false then). The text
// is read from left to right, and the "env -S" value and the expansion are
// each copied at most once, so the cost stays linear. reading says how the
// form is read (see Reading). When it is what wordForm gives, no quoting is
// left to read, the words env and sudo take as assignments are passed over
// whatever their name ("env a.b=1 rm"; sudo reads options again after one,
// as in "sudo A=b -u root rm"), and the value of "env -S" is its one word,
// read with its blanks back in place.
function commandForms(form: string, braces: boolean, reading: Reading): string[] {
  const { words } = reading;
  const escapes = form.includes("\\");
  let text = form;
  let index = 0;
  let split = false;
  // What takes assignment words now: "env" or "sudo" (the wrapper just read),
  // "env-operands" (env once its options have ended, at "--" or its first
  // assignment, in the shell reading) or "" (nothing).
  let assignments = "";
  // In the shell reading, the command as it stood before a wrapper was
  // removed ("setsid sleep 9" of "nice -n 5 setsid sleep 9"), so a rule
  // written against a wrapper still sees it when another wrapper comes first:
  // as written, and with the wrapper's name read without its directory
  // ("/usr/bin/setsid" as "setsid"). Given for the first wrapper of
  // LATER_SHELL_WRAPPERS, and for up to MAX_UNWRAPPED_FORMS other wrappers.
  const unwrapped: string[] = [];
  let unwrappedCount = 0;
  let laterWrapperSeen = false;
  // The names of the wrappers whose form as written was past the length limit.
  const longWrappers = new Set<string>();
  for (;;) {
    index = skipBlanks(text, index);
    const assignmentPattern =
      assignments === "env-operands" ? END_ASSIGNMENT : WRAPPER_ASSIGNMENT;
    const assignment = assignments === "" ? null : matchAt(assignmentPattern, text, index);
    if (assignment !== null && (assignments !== "sudo" || !assignment[0].startsWith("="))) {
      index += assignment[0].length;
      if (assignments === "sudo") {
        index = skipWrapperOptions(text, index, assignments, reading).index;
      } else if (reading.shell && reading.firstAssignment) {
        assignments = "env-operands";
      }
      continue;
    }
    const prefix =
      matchAt(words ? WORD_PREFIX : PREFIX, text, index) ?? matchAt(REDIRECT, text, index);
    if (prefix !== null) {
      index += prefix[0].length;
      continue;
    }
    const wrapper = matchAt(reading.shell ? SHELL_WRAPPER : WRAPPER, text, index);
    if (wrapper === null) break;
    const name = wrapper[1] ?? "";
    const skipped = skipWrapperOptions(text, index + wrapper[0].length, name, reading);
    const firstLater = !laterWrapperSeen && LATER_SHELL_WRAPPERS.has(name);
    if (firstLater) laterWrapperSeen = true;
    if (reading.shell && (firstLater || unwrappedCount < MAX_UNWRAPPED_FORMS)) {
      if (!firstLater) unwrappedCount += 1;
      // A form as written is kept only up to the length limit: the words of a
      // line can hold more blanks than the line ("&>a" reads as " &>a"), and
      // a form that long would count as a match for every reject/ask rule.
      // Past the limit, the wrapper's name is joined to the form the reading
      // ends with instead, so the wrapper is still seen. The form before the
      // first of LATER_SHELL_WRAPPERS is kept as well: the reading before
      // they were unwrapped ended there and refused it as too long, and the
      // name alone would lose the options a rule on that wrapper is about
      // ("stdbuf -oL*" against "stdbuf cat").
      if (text.length - index <= MAX_VALUE_LENGTH) {
        unwrapped.push(text.slice(index), name + " " + text.slice(index + wrapper[0].length));
      } else {
        if (firstLater) unwrapped.push(text.slice(index));
        longWrappers.add(name);
      }
    }
    index = skipped.index;
    assignments = words && (name === "env" || name === "sudo") ? name : "";
    if (reading.shell && name === "env" && skipped.end) assignments = "env-operands";
    if (!skipped.command || split) continue;
    if (words) {
      const value = matchAt(WORD, text, index);
      const line = (value?.[1] ?? "").split(WORD_BLANK).join(" ").replace(/\\[_t]/g, " ");
      text = unquote(line) + " " + text.slice(index + (value?.[0].length ?? 0));
      index = 0;
      split = true;
    } else if (escapes) {
      text = unquote(text.slice(index).replace(/\\[_t]/g, " "));
      index = 0;
      split = true;
    }
  }
  const forms = [text.slice(index), ...unwrapped];
  for (const name of longWrappers) forms.push(name + " " + text.slice(index));
  const word = matchAt(COMMAND_WORD, text, index);
  if (word !== null && (word[1] !== undefined || word[3] !== undefined)) {
    let rest = index + word[0].length;
    // A redirection operator whose target is the next word ("rm> x").
    if (word[3] !== undefined && /^[<>&]+$/.test(word[3])) {
      const target = matchAt(NEXT_WORD, text, rest);
      if (target !== null) rest += target[0].length;
    }
    forms.push((word[2] ?? "") + text.slice(rest));
  }
  const brace = braces ? matchAt(BRACE_WORD, text, index) : null;
  if (brace !== null) {
    const expanded = (brace[1] ?? "").split(",").join(" ") + text.slice(index + brace[0].length);
    forms.push(expanded);
    for (const expandedForm of commandForms(expanded, false, reading)) {
      forms.push(expandedForm);
    }
  }
  return forms;
}

// Every command chained or nested in a command line, trimmed.
function segmentsOf(command: string): string[] {
  return command
    .split(SEPARATORS)
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);
}

// A segment with the leading words of PLAIN_PREFIX removed.
function stripPlainPrefixes(segment: string): string {
  let index = 0;
  for (;;) {
    const match = matchAt(PLAIN_PREFIX, segment, index);
    if (match === null) return segment.slice(index);
    index += match[0].length;
  }
}

// The words as the shell reads them once quoting is removed: quotes and
// backslashes dropped (and the $ of $'...' / $"..."), so 'rm', "rm", \rm and
// r''m all read as rm.
function unquote(text: string): string {
  return text.replace(/\$(?=['"])/g, "").replace(/['"\\]/g, "");
}

// A quoted or escaped part of a word, with the characters that would read as
// a blank or a redirection replaced by their stand-ins.
function protectWord(content: string): string {
  return content.replace(/[\s<>]/g, (char) =>
    char === "<" ? WORD_LESS : char === ">" ? WORD_GREATER : WORD_BLANK,
  );
}

// A form of the words wordForm gives with the stand-ins turned back into a
// space, "<" and ">", so a pattern that holds an argument with a blank
// ("echo a b") matches it.
function restoreWord(form: string): string {
  return form.replace(/[\x00-\x02]/g, (char) =>
    char === WORD_LESS ? "<" : char === WORD_GREATER ? ">" : " ",
  );
}

// The words as the shell splits them, joined by one space each: quoting is
// removed as unquote does, but a blank that is part of a word (quoted, or
// after a backslash) becomes WORD_BLANK, and so does a word that is empty
// (""). A wrapper option's value and an assignment then stay one word, so
// "sudo -p 'a b' rm" reads as sudo, -p, one value and rm. Words are split
// where the shell splits them, on a space, a tab and a newline: any other
// character a pattern reads as a blank, such as a carriage return or a
// no-break space, is part of its word and becomes WORD_BLANK too. An
// unquoted "<" or ">" starts a word of its own unless a file descriptor
// number is before it, so a redirection glued to a word reads as one
// ("-u>x" as "-u >x"; the name of "{fd}>x" is dropped). When ampersand is
// set, so does an unquoted "&" that a ">" follows, which the shell reads as
// the "&>" redirection ("-u&>x" as "-u &>x"), unless it ends a ">&" or "<&".
// A quote that is never closed is dropped, and so is every later quote of its
// kind (none of them can close either), which keeps the reading linear; after
// a $'...' that is never closed there is no other one to read.
function wordForm({ text, ampersand }: { text: string; ampersand: boolean }): string {
  const words: string[] = [];
  let word = "";
  let quoted = false;
  // Whether the word so far is digits only, and its last character: both are
  // kept as the word grows, so that a run of "<" or ">" does not read the
  // word again for each of them.
  let digits = true;
  let last = "";
  const add = (part: string) => {
    if (part === "") return;
    word += part;
    last = part[part.length - 1] ?? "";
  };
  let singleCloses = true;
  let doubleCloses = true;
  let index = 0;
  const endWord = () => {
    if (word !== "" || quoted) words.push(word === "" ? WORD_BLANK : word);
    word = "";
    quoted = false;
    digits = true;
    last = "";
  };
  while (index < text.length) {
    const char = text[index] ?? "";
    const next = text[index + 1] ?? "";
    const ansi = char === "$" && next === "'" ? matchAt(ANSI_QUOTED, text, index + 1) : null;
    if (ansi !== null) {
      const read = protectWord((ansi[1] ?? "").replace(/\\/g, ""));
      digits = digits && /^[0-9]*$/.test(read);
      add(read);
      quoted = true;
      index += 1 + ansi[0].length;
    } else if (char === "'" || char === '"') {
      const single = char === "'";
      const closes = single ? singleCloses : doubleCloses;
      const part = closes ? matchAt(single ? SINGLE_QUOTED : DOUBLE_QUOTED, text, index) : null;
      if (part === null) {
        if (single) singleCloses = false;
        else doubleCloses = false;
        index += 1;
        continue;
      }
      const content = part[1] ?? "";
      const read = single ? content : content.replace(/\\\r?\n/g, "").replace(/\\/g, "");
      digits = digits && /^[0-9]*$/.test(read);
      add(protectWord(read));
      quoted = true;
      index += part[0].length;
    } else if (char === "\\") {
      // A backslash-newline joins two lines; any other escaped character is
      // part of the word.
      if (next === "\r" && text[index + 2] === "\n") index += 3;
      else {
        if (next !== "\n") {
          digits = digits && /^[0-9]?$/.test(next);
          add(protectWord(next));
        }
        index += 2;
      }
    } else if (char === " " || char === "\t" || char === "\n") {
      endWord();
      index += 1;
    } else {
      const ampersandStarts = last !== "<" && last !== ">" && (word !== "" || quoted);
      if (ampersand && char === "&" && next === ">" && ampersandStarts) endWord();
      const glued = digits || last === "<" || last === ">" || last === "&";
      if ((char === "<" || char === ">") && word !== "" && !glued) {
        // Only a word that ends in "}" can be the name of a descriptor.
        if (last === "}" && !quoted && DESCRIPTOR_NAME.test(word)) {
          word = "";
          digits = true;
          last = "";
        } else endWord();
      }
      // The $ of $'...' / $"..." is dropped with the quotes.
      if (char !== "$" || (next !== "'" && next !== '"')) {
        digits = digits && char >= "0" && char <= "9";
        add(/\s/.test(char) ? WORD_BLANK : char);
      }
      index += 1;
    }
  }
  endWord();
  return words.join(" ");
}

// The word env, also by path ("/usr/bin/env"), among the words of a command.
const ENV_WORD = /(?:^|[\s\/])env(?:\s|$)/;

// What stands for a command substitution in the command around it: one word.
const SUBSTITUTION = "_";

// The quoting shellSegments is inside: none (""), single quotes ("'"), an
// ANSI-C string ("$'", where a backslash escapes the next character), or
// double quotes ('"', where only "$(" and a backtick are read).
type Quote = "" | "'" | "$'" | '"';

// Every command chained or nested in a command line, split where the shell
// splits it: on ; & | newlines, parentheses and backticks outside quotes, and
// inside double quotes where "$(" or a backtick opens a command substitution
// (which reads as unquoted text up to its ")" or closing backtick). So
// "true; sudo -p 'a;b' rm" gives "sudo -p 'a;b' rm". A command substitution
// ("$(...)" or a backtick) is its own command. When substitutions is set, it
// and "<(...)" / ">(...)" are also one word (SUBSTITUTION) of the command
// around it, so "sudo -u $(id -un) rm" also gives "sudo -u _ rm"; when it
// is not, the command around it is cut there instead, as the earlier
// readings cut it. When comments is set, a comment (a "#" at the
// start of a word, outside quotes) runs to the end of its line and is left
// out: a word starts at the start of the line and right after an unescaped
// blank, newline, ";", "&", "|", "(" or a ")" that closes a "(" grouping
// commands, not after an escaped character or the ")" or backtick that
// closes a command substitution ("$(x)#y" is one word). An "&" that starts the
// "&>" redirection or ends ">&" or "<&" does not split. A backslash escapes
// the next character outside single quotes, and a quote that is never closed
// runs to the end of the line. One pass from left to right.
function shellSegments({
  command,
  comments,
  substitutions,
}: {
  command: string;
  // Whether a comment is left out of the command it ends.
  comments: boolean;
  // Whether a command substitution is also one word of the command around it,
  // rather than a place where that command is cut.
  substitutions: boolean;
}): string[] {
  const segments: string[] = [];
  // Each open "(" or backtick: whether it is a backtick, whether it was
  // opened inside double quotes, whether it opens a command substitution
  // (not a "(" that groups commands), and the command around it read so far
  // when the substitution is read as one word of it (null otherwise).
  const open: Array<{
    backtick: boolean;
    double: boolean;
    substitution: boolean;
    outer: string | null;
  }> = [];
  let quote: Quote = "";
  // The command being read is prefix followed by command.slice(start, index).
  let prefix = "";
  let start = 0;
  const cut = (index: number, length: number) => {
    segments.push(prefix + command.slice(start, index));
    prefix = "";
    start = index + length;
  };
  // Close the innermost "(" or backtick, which is at index.
  const close = (index: number) => {
    const entry = open.pop();
    quote = entry?.double === true ? '"' : "";
    if (entry === undefined || entry.outer === null) return cut(index, 1);
    segments.push(prefix + command.slice(start, index));
    prefix = entry.outer + SUBSTITUTION;
    start = index + 1;
  };
  // Whether a word starts at the character being read.
  let boundary = true;
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index] ?? "";
    const next = command[index + 1] ?? "";
    const previous = command[index - 1] ?? "";
    const wordStart = boundary;
    boundary = false;
    if (quote === "'") {
      if (char === "'") quote = "";
    } else if (quote === "$'") {
      if (char === "\\") index += 1;
      else if (char === "'") quote = "";
    } else if (char === "\\") {
      index += 1;
    } else if (quote === '"' && char === '"') {
      quote = "";
    } else if (quote === '"' && !(char === "$" && next === "(") && char !== "\x60") {
      // Any other character inside double quotes is part of the word.
    } else if (char === "#" && quote === "" && comments && wordStart) {
      const newline = command.indexOf("\n", index);
      const stop = newline === -1 ? command.length : newline;
      cut(index, stop - index);
      index = stop - 1;
    } else if (quote === "" && (char === " " || char === "\t")) {
      boundary = true;
    } else if (char === "'" || char === '"') {
      quote = char === "'" ? "'" : '"';
    } else if (char === "$" && next === "'") {
      quote = "$'";
      index += 1;
    } else if (char === "\x60" && open[open.length - 1]?.backtick === true) {
      close(index);
    } else if (
      char === "\x60" ||
      (next === "(" && (char === "$" || (substitutions && (char === "<" || char === ">"))))
    ) {
      const length = char === "\x60" ? 1 : 2;
      const outer = substitutions ? prefix + command.slice(start, index) : null;
      open.push({ backtick: char === "\x60", double: quote === '"', substitution: true, outer });
      quote = "";
      if (substitutions) {
        prefix = "";
        start = index + length;
      } else cut(index, length);
      index += length - 1;
      boundary = true;
    } else if (char === "(") {
      open.push({ backtick: false, double: false, substitution: false, outer: null });
      cut(index, 1);
      boundary = true;
    } else if (char === ")") {
      const top = open[open.length - 1];
      boundary = top === undefined || !top.substitution;
      if (top?.backtick === false) close(index);
      else cut(index, 1);
    } else if (char === "&") {
      // The raw characters around it are read, so an escaped "\>&" does not split here;
      // the earlier readings split on every "&", so that form is still tested.
      if (next !== ">" && previous !== ">" && previous !== "<") {
        cut(index, 1);
        boundary = true;
      }
    } else if (char === ";" || char === "|" || char === "\n") {
      cut(index, 1);
      boundary = true;
    }
  }
  segments.push(prefix + command.slice(start));
  // The commands around a substitution that never closes.
  for (const entry of open) if (entry.outer !== null) segments.push(entry.outer);
  return segments.map((segment) => segment.trim()).filter((segment) => segment.length > 0);
}

// The forms of the reading added to the earlier ones for a closer shell
// reading: the line split by shellSegments, with and without leaving out
// comments and with and without reading a substitution as one word (so
// neither can take away a command the other reading finds),
// each command read as the words
// wordForm gives with "&>" read as a redirection, and with the shell
// reading of commandForms (see Reading), once without abbreviations and,
// when the command has a long option, once with them.
function shellForms(command: string): string[] {
  const forms: string[] = [];
  const segments = new Set<string>();
  for (const comments of [true, false]) {
    for (const substitutions of [true, false]) {
      for (const segment of shellSegments({ command, comments, substitutions })) {
        segments.add(segment);
      }
    }
  }
  for (const segment of segments) {
    const words = wordForm({ text: segment, ampersand: true });
    for (const abbreviations of LONG_OPTION.test(segment) ? [false, true] : [false]) {
      // Ending env's options at its first assignment is read next to the
      // reading that does not, so the words it passes over stay a form too.
      for (const firstAssignment of ENV_WORD.test(words) ? [true, false] : [true]) {
        const reading = { abbreviations, words: true, shell: true, firstAssignment };
        for (const form of commandForms(words, true, reading)) forms.push(form);
      }
    }
  }
  return forms;
}

// The values reject/ask rules test a shell command line against: the forms
// the earlier plugin tested (the whole line, every segment, and every segment
// with PLAIN_PREFIX removed), and for the line and every segment, also with
// its lines joined at a backslash-newline and with its quotes removed, the
// forms commandForms gives, each also with its runs of blanks read as one
// space. The line and every segment are read once more as the words wordForm
// gives, and a form found that way is also tested with the stand-ins of
// wordForm turned back. A form with a long option is read twice: with only
// the options spelled in full, as before, and with abbreviated ones too. Last,
// the forms shellForms gives are added. Each of these readings is added to
// the earlier ones, so none takes a form away.
// A line longer than MAX_VALUE_LENGTH is tested only as a whole.
function commandCandidates(command: string): string[] {
  const line = command.trim();
  if (line === "" || line.length > MAX_VALUE_LENGTH) return [line];
  const segments = segmentsOf(command);
  const forms = new Set<string>([line, ...segments, ...segments.map(stripPlainPrefixes)]);
  const bases = new Set<string>([line, ...segments]);
  const joined = command.replace(/\\\r?\n/g, "");
  if (joined !== command) {
    bases.add(joined.trim());
    for (const segment of segmentsOf(joined)) bases.add(segment);
  }
  const wordBases = new Set<string>();
  for (const base of [...bases]) {
    bases.add(unquote(base).trim());
    wordBases.add(wordForm({ text: base, ampersand: false }));
  }
  // A carriage return is part of a word for the shell, so the words are also
  // read without splitting the line on it.
  if (joined.includes("\r")) {
    for (const segment of joined.split(SHELL_SEPARATORS)) {
      wordBases.add(wordForm({ text: segment, ampersand: false }));
    }
  }
  for (const words of [false, true]) {
    for (const base of words ? wordBases : bases) {
      for (const abbreviations of LONG_OPTION.test(base) ? [false, true] : [false]) {
        const reading = { abbreviations, words, shell: false };
        for (const form of commandForms(base, true, reading)) {
          forms.add(form);
        }
      }
    }
  }
  for (const form of shellForms(command)) forms.add(form);
  for (const form of [...forms]) {
    if (WORD_MARKS.test(form)) forms.add(restoreWord(form));
  }
  for (const form of [...forms]) forms.add(form.replace(/\s+/g, " ").trim());
  forms.delete("");
  return [...forms];
}

function candidates(rule: Rule, key: string, call: Call): string[] {
  if (key === "cmd" && call.shell !== null) {
    if (rule.action === "allow") return [call.shell.command];
    if (call.commandForms === null) call.commandForms = commandCandidates(call.shell.command);
    return call.commandForms;
  }
  const value = call.event.input[key];
  return typeof value === "string" ? [value] : [];
}

function valueMatch(rule: Rule, patterns: RegExp[], value: string): Match | null {
  if (value.length > MAX_VALUE_LENGTH) return rule.action === "allow" ? null : "too-long";
  return patterns.some((pattern) => pattern.test(value)) ? "pattern" : null;
}

function ruleMatch(compiled: CompiledRule, call: Call): Match | null {
  const { rule } = compiled;
  const restrictive = rule.action !== "allow";
  if (compiled.broken) return restrictive ? "unchecked" : null;
  try {
    const toolMatches =
      compiled.tool.test(call.event.tool) ||
      (call.shell !== null && SHELL_TOOLS.has(rule.tool.toLowerCase()));
    if (!toolMatches) return null;
    let match: Match = "pattern";
    for (const [key, patterns] of compiled.matchers) {
      let found: Match | null = null;
      for (const value of candidates(rule, key, call)) {
        found = valueMatch(rule, patterns, value);
        if (found !== null) break;
      }
      if (found === null) return null;
      if (found !== "pattern") match = found;
    }
    return match;
  } catch {
    return restrictive ? "unchecked" : null;
  }
}

// Why a reject/ask rule matched without its patterns deciding, or "" when
// they did: shown in the ask dialog and returned when the call is refused.
function uncheckedReason(match: Match, tool: string): string {
  if (match === "too-long") {
    return (
      "This " + tool + " call has a value longer than " + MAX_VALUE_LENGTH +
      " characters, too long for the rulesync permission rules to check."
    );
  }
  if (match === "unchecked") {
    return (
      "A rulesync permission rule could not be checked against this " + tool +
      " call (a pattern failed to compile or matching failed)."
    );
  }
  return "";
}

function fenced(text: string): string {
  let longest = 2;
  for (const run of text.match(/\x60+/g) ?? []) {
    if (run.length > longest) longest = run.length;
  }
  const fence = "\x60".repeat(longest + 1);
  return fence + "\n" + text + "\n" + fence;
}

export default function (amp: PluginAPI) {
  amp.on("tool.call", async (event, ctx) => {
    try {
      let shell: ShellCommand | null = null;
      try {
        shell = amp.helpers.shellCommandFromToolCall(event);
      } catch {
        shell = null;
      }
      const call: Call = { event, shell, commandForms: null };
      let rule: Rule | undefined;
      let reason = "";
      for (const compiled of COMPILED) {
        const match = ruleMatch(compiled, call);
        if (match === null) continue;
        rule = compiled.rule;
        reason = uncheckedReason(match, event.tool);
        break;
      }
      if (rule === undefined || rule.action === "allow") return { action: "allow" };
      if (rule.action === "ask") {
        const shown = fenced(shell?.command ?? JSON.stringify(event.input, null, 2));
        let confirmed = false;
        try {
          confirmed = await ctx.ui.confirm({
            title: "Allow " + event.tool + "?",
            message: reason === "" ? shown : reason + "\n\n" + shown,
            confirmButtonText: "Allow",
            requireHuman: true,
          });
        } catch {
          // No one can answer the prompt here, so the call is refused.
        }
        if (confirmed) return { action: "allow" };
        return {
          action: "reject-and-continue",
          message: "The user did not allow this " + event.tool + " call.",
        };
      }
      if (reason !== "") {
        return { action: "reject-and-continue", message: reason + " The call is refused." };
      }
      return {
        action: "reject-and-continue",
        message: rule.message ?? "A rulesync permission rule blocks this " + event.tool + " call.",
      };
    } catch {
      // Anything unexpected (a malformed call, a call that cannot be shown):
      // refused rather than let through unchecked.
      return {
        action: "reject-and-continue",
        message:
          "The rulesync permission rules could not be checked against this tool call. The call is refused.",
      };
    }
  });
}
`;

/**
 * Build the source of the rulesync-owned Amp permissions plugin. Amp removed
 * its declarative permission rules (`amp.permissions`) on 2026-12-04 and now
 * controls tool use only through a plugin `tool.call` handler, so the rules
 * are embedded as data and evaluated by a small fixed matcher. A tool call no
 * rule matches is allowed, which is Amp's own default.
 *
 * @see https://ampcode.com/docs/tools#permissions
 * @see https://ampcode.com/docs/customize/plugins#example-plugin-permissions
 */
export function generateAmpPermissionsPluginCode(rules: AmpPluginRule[]): string {
  const header = "// Generated by rulesync. Do not edit manually.\n";
  if (rules.length === 0) return `${header}export default function () {}\n`;
  return [
    header,
    'import type { PluginAPI, ShellCommand, ToolCall } from "@ampcode/plugin";\n',
    "\n",
    "type Rule = {\n",
    "  tool: string;\n",
    '  action: "allow" | "ask" | "reject";\n',
    "  matches?: Record<string, string[]>;\n",
    "  message?: string;\n",
    "  regex?: true;\n",
    "};\n",
    "\n",
    `const RULES: Rule[] = ${JSON.stringify(rules, null, 2)};\n`,
    "\n",
    PLUGIN_RUNTIME,
  ].join("");
}

/** The generated `rulesync-permissions.ts` plugin file. */
export class AmpPermissionsPluginFile extends ToolFile {
  validate(): ValidationResult {
    return { success: true, error: null };
  }
}

/**
 * Build the plugin file from the ordered rule candidates, reporting what each
 * conversion widened or skipped.
 */
export function createAmpPermissionsPluginFile({
  outputRoot = process.cwd(),
  entries,
  global,
  logger,
}: {
  outputRoot?: string;
  entries: Array<{ entry: Record<string, unknown>; regex: boolean }>;
  global: boolean;
  logger?: Logger;
}): AmpPermissionsPluginFile {
  const relativeDirPath = global ? AMP_PLUGINS_GLOBAL_DIR : AMP_PLUGINS_PROJECT_DIR;
  const pluginPath = join(relativeDirPath, AMP_PERMISSIONS_PLUGIN_FILE_NAME);
  const rules: AmpPluginRule[] = [];
  for (const { entry, regex } of entries) {
    const { rule, warnings } = toAmpPluginRule({ entry, regex });
    for (const warning of warnings) {
      logger?.warn(`Amp permission rule ${formatEntry(entry)} in ${pluginPath}: ${warning}.`);
    }
    if (rule) rules.push(rule);
  }
  return new AmpPermissionsPluginFile({
    outputRoot,
    relativeDirPath,
    relativeFilePath: AMP_PERMISSIONS_PLUGIN_FILE_NAME,
    fileContent: generateAmpPermissionsPluginCode(rules),
  });
}

export function formatEntry(entry: unknown): string {
  try {
    return JSON.stringify(entry);
  } catch (error) {
    return `(unprintable: ${formatError(error)})`;
  }
}
