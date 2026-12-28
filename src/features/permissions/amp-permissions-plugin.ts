// cspell:ignore coproc redirections getopt uutils -- the bash coproc keyword, shell redirections, getopt_long and uutils coreutils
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
import {
  SHELL_COMMAND_FORMS_CONSTANTS,
  SHELL_COMMAND_FORMS_FUNCTIONS,
} from "./shell-command-forms-runtime.js";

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
 * plain source text (no backtick, which `\x60` stands for), so it can sit in
 * this raw template unchanged; the part that works out the command forms is
 * shared with the generated Pi extension (`shell-command-forms-runtime.ts`).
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

${SHELL_COMMAND_FORMS_CONSTANTS}// Why a rule matched: its patterns, a value too long to test, or a rule that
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

${SHELL_COMMAND_FORMS_FUNCTIONS}function candidates(rule: Rule, key: string, call: Call): string[] {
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
