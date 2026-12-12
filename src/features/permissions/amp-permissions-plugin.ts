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

function isRegexPattern(pattern: string): boolean {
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
 * - Patterns are compiled once, when the plugin loads. A rule whose pattern
 *   fails to compile matches every call when it is `reject`/`ask` and none
 *   when it is `allow`, so one bad pattern cannot stop the plugin loading.
 * - For a `reject`/`ask` rule on `cmd`, every command chained or nested in the
 *   command line (split on `;`, `&`, `|`, newlines, parentheses and
 *   backticks, so `&&`, `||` and `$(...)` too) is tested as well as the whole
 *   line, also with leading shell keywords, `{`, `!`, wrappers (`time`,
 *   `exec`, `command`, `builtin`, `nohup`, `sudo`, `env`) and `VAR=value`
 *   assignments stripped, so `true && rm -rf /` and `if x; then rm -rf /; fi`
 *   still hit a `rm *` rule. An `allow` rule is tested against the whole line
 *   only.
 * - A value longer than 10,000 characters is not tested (bounding the cost of
 *   a slow regular expression): it counts as a match for a `reject`/`ask` rule
 *   and as no match for an `allow` rule.
 * - An error while matching counts as a match for a `reject`/`ask` rule and as
 *   no match for an `allow` rule (fail-closed).
 */
const PLUGIN_RUNTIME = String.raw`type CompiledRule = {
  rule: Rule;
  // Set when a pattern failed to compile: the rule then matches every call
  // when it is reject/ask and none when it is allow.
  broken: boolean;
  tool: RegExp;
  matchers: Array<[string, RegExp[]]>;
};

const SHELL_TOOLS = new Set(["bash", "shell_command"]);

// Longest value tested against a pattern, to bound the cost of a slow regular
// expression. A longer value counts as a match for a reject/ask rule.
const MAX_VALUE_LENGTH = 10000;

// Split points of a shell command line: ; & | newlines, parentheses and
// backticks, which also covers &&, || and $(...).
const SEPARATORS = /[;&|\n\r()\x60]/;

// Leading words that run the command after them: shell keywords, grouping,
// negation, wrappers and variable assignments.
const PREFIX =
  /^(?:if|then|do|else|elif|while|until|\{|!|time|exec|command|builtin|nohup|sudo|env|[A-Za-z_][A-Za-z0-9_]*=\S*)\s+/;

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

function stripPrefixes(segment: string): string {
  let current = segment;
  for (;;) {
    const next = current.replace(PREFIX, "");
    if (next === current) return current;
    current = next;
  }
}

function candidates(
  rule: Rule,
  key: string,
  event: ToolCall,
  shell: ShellCommand | null,
): string[] {
  if (key === "cmd" && shell !== null) {
    if (rule.action === "allow") return [shell.command];
    const segments = shell.command
      .split(SEPARATORS)
      .map((segment) => segment.trim())
      .filter((segment) => segment.length > 0);
    const stripped = segments.map(stripPrefixes).filter((segment) => segment.length > 0);
    return [shell.command.trim(), ...segments, ...stripped];
  }
  const value = event.input[key];
  return typeof value === "string" ? [value] : [];
}

function valueMatches(rule: Rule, patterns: RegExp[], value: string): boolean {
  if (value.length > MAX_VALUE_LENGTH) return rule.action !== "allow";
  return patterns.some((pattern) => pattern.test(value));
}

function ruleMatches(compiled: CompiledRule, event: ToolCall, shell: ShellCommand | null): boolean {
  const { rule } = compiled;
  if (compiled.broken) return rule.action !== "allow";
  try {
    const toolMatches =
      compiled.tool.test(event.tool) ||
      (shell !== null && SHELL_TOOLS.has(rule.tool.toLowerCase()));
    if (!toolMatches) return false;
    return compiled.matchers.every(([key, patterns]) =>
      candidates(rule, key, event, shell).some((value) => valueMatches(rule, patterns, value)),
    );
  } catch {
    return rule.action !== "allow";
  }
}

function fenced(text: string): string {
  const runs = text.match(/\x60+/g) ?? [];
  const fence = "\x60".repeat(Math.max(3, ...runs.map((run) => run.length + 1)));
  return fence + "\n" + text + "\n" + fence;
}

export default function (amp: PluginAPI) {
  amp.on("tool.call", async (event, ctx) => {
    let shell: ShellCommand | null = null;
    try {
      shell = amp.helpers.shellCommandFromToolCall(event);
    } catch {
      shell = null;
    }
    const match = COMPILED.find((compiled) => ruleMatches(compiled, event, shell));
    if (!match || match.rule.action === "allow") return { action: "allow" };
    if (match.rule.action === "ask") {
      try {
        const confirmed = await ctx.ui.confirm({
          title: "Allow " + event.tool + "?",
          message: fenced(shell?.command ?? JSON.stringify(event.input, null, 2)),
          confirmButtonText: "Allow",
          requireHuman: true,
        });
        if (confirmed) return { action: "allow" };
      } catch {
        // No one can answer the prompt here, so the call is refused.
      }
      return {
        action: "reject-and-continue",
        message: "The user did not allow this " + event.tool + " call.",
      };
    }
    return {
      action: "reject-and-continue",
      message: match.rule.message ?? "A rulesync permission rule blocks this " + event.tool + " call.",
    };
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
