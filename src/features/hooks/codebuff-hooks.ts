import { CODEBUFF_AGENTS_DIR, CODEBUFF_HOOKS_FILE_NAME } from "../../constants/codebuff-paths.js";
import {
  CANONICAL_TO_CODEBUFF_EVENT_NAMES,
  CODEBUFF_HOOK_EVENTS,
  CODEBUFF_TO_CANONICAL_EVENT_NAMES,
} from "../../types/hooks.js";
import type { Logger } from "../../utils/logger.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";
import { isPlainObject } from "../../utils/type-guards.js";
import {
  exactMatcherNames,
  normalizeExactNamesMatcher,
  replaceMatcherNames,
} from "./hook-matcher-tool-names.js";
import { SettingsJsonHooks, type SettingsJsonHooksSpec } from "./settings-json-hooks.js";
import type { ToolHooksConverterConfig } from "./tool-hooks-converter.js";
import type { ToolHooksSettablePaths } from "./tool-hooks.js";

/**
 * Freebuff Desktop's hook limits (`common/src/desktop-cloud/hooks.ts`): a longer
 * `timeout` (seconds) is cut to 60, and the file loads at most 200 hooks.
 * @see https://github.com/CodebuffAI/freebuff/blob/9cd8afdd0c21c74e639250d0299247435e314eba/common/src/desktop-cloud/hooks.ts
 */
const CODEBUFF_HOOK_TIMEOUT_MAX_SECONDS = 60;
const CODEBUFF_HOOK_FILE_MAX_HOOKS = 200;

/**
 * Claude Code tool names a Freebuff matcher may use (`CLAUDE_CODE_TOOL_NAMES`),
 * and the Freebuff tool each one means. A matcher may also name the Freebuff
 * tool directly; import maps those back to the Claude Code (canonical) name.
 */
const CANONICAL_TO_CODEBUFF_TOOL_NAMES: Readonly<Record<string, string>> = {
  Bash: "run_terminal_command",
  Write: "write_file",
  Edit: "str_replace",
  MultiEdit: "str_replace",
  Read: "read_files",
  Grep: "code_search",
  Glob: "glob",
  LS: "list_directory",
};

// `str_replace` is both `Edit` and `MultiEdit`, so an imported guard on it
// keeps covering both in other targets.
const CODEBUFF_TO_CANONICAL_TOOL_NAMES: Readonly<Record<string, string>> = {
  run_terminal_command: "Bash",
  write_file: "Write",
  str_replace: "Edit|MultiEdit",
  read_files: "Read",
  code_search: "Grep",
  glob: "Glob",
  list_directory: "LS",
};

/**
 * Claude Code tool names with no Freebuff tool behind them
 * (`CLAUDE_CODE_UNMAPPED_TOOL_NAMES`). Freebuff reports a matcher naming one
 * as an entry error, so the hook never runs.
 */
const CODEBUFF_UNMAPPED_TOOL_NAMES: ReadonlySet<string> = new Set([
  "NotebookEdit",
  "NotebookRead",
  "WebFetch",
  "WebSearch",
  "Task",
  "Agent",
  "TodoWrite",
  "TodoRead",
  "BashOutput",
  "KillShell",
  "KillBash",
  "ExitPlanMode",
  "SlashCommand",
  "Skill",
  "AskUserQuestion",
  "ListMcpResourcesTool",
  "ReadMcpResourceTool",
]);

const MAPPED_CODEBUFF_TOOLS: ReadonlySet<string> = new Set([
  ...Object.values(CANONICAL_TO_CODEBUFF_TOOL_NAMES),
  // Freebuff tools a Claude Code name also selects (`CLAUDE_CODE_ALSO_MATCHES`).
  "process_start",
  "process_write",
  "terminal_write",
  "request_elevation",
  "apply_patch",
]);
const MAPPED_BY_LOWER_CASE: ReadonlyMap<string, string> = new Map(
  Object.keys(CANONICAL_TO_CODEBUFF_TOOL_NAMES).map((name) => [name.toLowerCase(), name]),
);
const REGEX_CHARS = /[.*+?()[\]{}^$\\]/;

const isWildcardName = (name: string): boolean => name === "*" || name === ".*";

/** A Claude Code name no Freebuff tool answers to: unmapped, or a mapped one in the wrong case. */
function isDeadToolName(name: string): boolean {
  if (CODEBUFF_UNMAPPED_TOOL_NAMES.has(name)) return true;
  if (MAPPED_CODEBUFF_TOOLS.has(name)) return false;
  const known = MAPPED_BY_LOWER_CASE.get(name.toLowerCase());
  return known !== undefined && known !== name;
}

/**
 * Why Freebuff would reject a matcher, or `null`. Mirrors upstream
 * `matcherProblem`: matchers are `|`-separated tool names, not regexes (only
 * `*` and `.*` alone mean every tool), a written matcher must name a tool, and
 * a Claude Code tool name Freebuff has no tool for is an error. Any other
 * unknown name passes: it may be an integration tool known only at run time.
 */
function codebuffMatcherProblem(matcher: string): string | null {
  if (matcher === "") return null;
  const names = matcher
    .split("|")
    .map((name) => name.trim())
    .filter(Boolean);
  if (names.length === 0) return "it names no tool";
  if (names.some((name) => !isWildcardName(name) && REGEX_CHARS.test(name))) {
    return "Freebuff matchers are tool names separated by |, not regular expressions";
  }
  const dead = names.find(isDeadToolName);
  if (dead !== undefined) return `Freebuff has no ${quoteValueForWarning(dead)} tool`;
  return null;
}

/**
 * Why Freebuff Desktop's approval dialog would refuse to show a command, so
 * the hook can never be switched on, or `null`. Mirrors upstream
 * `hookCommandProblem`: printable ASCII plus newlines, at most 4000
 * characters, no blank-line runs, no trailing spaces, at most 8 spaces in a row.
 */
function codebuffCommandProblem(command: string): string | null {
  if (!command.trim()) return "it is empty";
  if (command.length > 4000) return "it is longer than 4000 characters";
  if (!/^[\x20-\x7e\n]*$/.test(command)) {
    return "it has curly quotes or other characters outside printable ASCII";
  }
  if (command.includes("\n\n\n")) return "it has blank lines";
  if (/ (\n|$)/.test(command)) return "a line ends with a space";
  if (command.includes(" ".repeat(9))) return "it has more than 8 spaces in a row";
  return null;
}

/**
 * Why the approval dialog would refuse to show a matcher, or `null` (upstream
 * `hookMatcherApprovalProblem`): at most 512 printable ASCII characters.
 */
function codebuffMatcherApprovalProblem(matcher: string): string | null {
  if (matcher.length > 512) return "it is longer than 512 characters";
  if (!/^[\x20-\x7e]*$/.test(matcher)) return "it has characters outside printable ASCII";
  return null;
}

/**
 * Map the Freebuff tool names of an imported matcher back to Claude Code
 * names. `str_replace` widens to `Edit|MultiEdit`, so a list of exact names that
 * also has `Edit` (`str_replace|Edit`) is deduplicated rather than written
 * as `Edit|MultiEdit|Edit`.
 */
function codebuffMatcherToCanonical(matcher: string): string {
  const replaced = replaceMatcherNames(matcher, CODEBUFF_TO_CANONICAL_TOOL_NAMES);
  const names = exactMatcherNames(replaced);
  return names ? [...new Set(names)].join("|") : replaced;
}

// Freebuff Desktop runs only `command` hooks with `timeout` in seconds (the
// canonical unit). There is no project directory variable: hooks run from the
// user file for every project, so commands are written as-is.
const CODEBUFF_CONVERTER_CONFIG: ToolHooksConverterConfig = {
  supportedEvents: CODEBUFF_HOOK_EVENTS,
  canonicalToToolEventNames: CANONICAL_TO_CODEBUFF_EVENT_NAMES,
  toolToCanonicalEventNames: CODEBUFF_TO_CANONICAL_EVENT_NAMES,
  projectDirVar: "",
  supportedHookTypes: new Set(["command"]),
  matcherTranslation: {
    // Freebuff takes the Claude Code names as they are (and widens `Bash`,
    // `Edit` and `Write` to the related Freebuff tools), so generate keeps them
    // unless the matcher holds something Freebuff cannot read: a comma list
    // (it splits on `|` only) or a character outside the printable ASCII its
    // approval dialog accepts, such as a tab or no-break space. Rewriting a matcher that already
    // works would also ask the user to approve it again.
    toTool: ({ matcher }) =>
      /,|[^\x20-\x7e]/.test(matcher) ? normalizeExactNamesMatcher(matcher) : matcher,
    toCanonical: codebuffMatcherToCanonical,
  },
};

const CODEBUFF_SPEC: SettingsJsonHooksSpec = {
  displayName: "Codebuff",
  overrideKey: "codebuff",
  converterConfig: CODEBUFF_CONVERTER_CONFIG,
  // Only the two runnable events are written; any other override key is
  // dropped (Freebuff reads `SessionStart`, `UserPromptSubmit` and `Stop` but
  // never runs them).
  knownOverrideEvents: [],
};

/**
 * Codebuff (Freebuff) user hooks.
 *
 * Freebuff Desktop reads `~/.agents/hooks.json` in Claude Code's hooks format
 * — `{ "hooks": { "<Event>": [{ "matcher"?: "<names>", "hooks": [{ "type":
 * "command", "command", "timeout"? }] }] } }` — and runs `PreToolUse` and
 * `PostToolUse` hooks before and after the agent uses a tool on the user's
 * computer. The Freebuff CLI does not run them, and a new or changed hook stays
 * off until the user switches it on in Desktop's Settings > Hooks. There is no
 * project-level file, so the adapter is global-only.
 *
 * Desktop's Settings and the CLI's `/import` command add hooks to the same
 * file, so generation merges the `hooks` key into it (see
 * `SHARED_CONFIG_OWNERSHIP`), never deletes it, and honors
 * `preserveUnownedHooks`.
 *
 * @see https://github.com/CodebuffAI/freebuff/blob/9cd8afdd0c21c74e639250d0299247435e314eba/common/src/desktop-cloud/hooks.ts
 * @see https://github.com/CodebuffAI/freebuff/blob/9cd8afdd0c21c74e639250d0299247435e314eba/common/src/desktop-cloud/hooks-host.ts
 */
export class CodebuffHooks extends SettingsJsonHooks {
  static override getSpec(): SettingsJsonHooksSpec {
    return CODEBUFF_SPEC;
  }

  static override getSettablePaths(_options: { global?: boolean } = {}): ToolHooksSettablePaths {
    // Global-only: the processor supplies the home directory as outputRoot.
    return { relativeDirPath: CODEBUFF_AGENTS_DIR, relativeFilePath: CODEBUFF_HOOKS_FILE_NAME };
  }

  static override supportsPreserveUnowned(): boolean {
    return true;
  }

  /**
   * Desktop's Settings and `/import` write hooks into the same file, and the
   * target is newer than `preserveUnownedHooks`, so their hooks are kept unless
   * the config file sets the option to `false`.
   */
  static override preservesUnownedByDefault(): boolean {
    return true;
  }

  /**
   * Warns when the merged file — generated hooks plus the ones kept from
   * Freebuff — holds more hooks than Freebuff Desktop loads.
   */
  static override async fromRulesyncHooks(
    params: Parameters<typeof SettingsJsonHooks.fromRulesyncHooks>[0],
  ): Promise<SettingsJsonHooks> {
    const result = await super.fromRulesyncHooks(params);
    const hookCount = countHooks(JSON.parse(result.getFileContent()));
    if (hookCount > CODEBUFF_HOOK_FILE_MAX_HOOKS) {
      params.logger?.warn(
        `Codebuff hooks: ~/.agents/hooks.json holds ${hookCount} hooks, but Freebuff Desktop loads at most ${CODEBUFF_HOOK_FILE_MAX_HOOKS}; the rest are reported as errors and never run.`,
      );
    }
    return result;
  }

  /**
   * Skips matcher groups Freebuff would reject (a regex matcher, a Claude Code
   * tool name Freebuff has no tool for, or a matcher the approval dialog cannot
   * show) and hooks whose command the approval dialog cannot show, and cuts a
   * `timeout` above 60 s to the cap Freebuff applies anyway.
   */
  static override adjustGeneratedHooks({
    hooks,
    logger,
  }: {
    hooks: Record<string, unknown[]>;
    logger?: Logger;
  }): Record<string, unknown[]> {
    const result: Record<string, unknown[]> = {};
    for (const [eventName, groups] of Object.entries(hooks)) {
      const kept: unknown[] = [];
      for (const group of groups) {
        if (!isPlainObject(group)) {
          kept.push(group);
          continue;
        }
        const matcher = typeof group.matcher === "string" ? group.matcher : "";
        const problem = codebuffMatcherProblem(matcher) ?? codebuffMatcherApprovalProblem(matcher);
        if (problem !== null) {
          logger?.warn(
            `Codebuff hooks: skipping ${eventName} hooks with matcher ${quoteValueForWarning(matcher)}: ${problem}.`,
          );
          continue;
        }
        const groupHooks = (Array.isArray(group.hooks) ? group.hooks : []).filter((hook) => {
          const command =
            isPlainObject(hook) && typeof hook.command === "string" ? hook.command : "";
          const commandProblem = codebuffCommandProblem(command);
          if (commandProblem === null) {
            return true;
          }
          logger?.warn(
            `Codebuff hooks: skipping ${eventName} hook ${quoteValueForWarning(command)}: ${commandProblem}, so Freebuff Desktop cannot show it for approval.`,
          );
          return false;
        });
        if (groupHooks.length === 0) {
          continue;
        }
        kept.push({
          ...group,
          hooks: groupHooks.map((hook) => clampTimeout({ hook, eventName, logger })),
        });
      }
      if (kept.length > 0) {
        result[eventName] = kept;
      }
    }
    return result;
  }
}

function clampTimeout({
  hook,
  eventName,
  logger,
}: {
  hook: unknown;
  eventName: string;
  logger?: Logger;
}): unknown {
  if (
    !isPlainObject(hook) ||
    typeof hook.timeout !== "number" ||
    !(hook.timeout > CODEBUFF_HOOK_TIMEOUT_MAX_SECONDS)
  ) {
    return hook;
  }
  logger?.warn(
    `Codebuff hooks: cutting the ${hook.timeout}s timeout of a ${eventName} hook to ${CODEBUFF_HOOK_TIMEOUT_MAX_SECONDS}s, the most Freebuff Desktop allows.`,
  );
  return { ...hook, timeout: CODEBUFF_HOOK_TIMEOUT_MAX_SECONDS };
}

/** The number of hooks in a Claude-Code-shaped `{ hooks: { <Event>: [group] } }` file. */
function countHooks(file: unknown): number {
  if (!isPlainObject(file) || !isPlainObject(file.hooks)) {
    return 0;
  }
  let count = 0;
  for (const groups of Object.values(file.hooks)) {
    for (const group of Array.isArray(groups) ? groups : []) {
      if (isPlainObject(group) && Array.isArray(group.hooks)) {
        count += group.hooks.length;
      }
    }
  }
  return count;
}
