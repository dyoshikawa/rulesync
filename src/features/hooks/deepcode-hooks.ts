import { DEEPCODE_DIR, DEEPCODE_HOOKS_FILE_NAME } from "../../constants/deepcode-paths.js";
import {
  CANONICAL_TO_DEEPCODE_EVENT_NAMES,
  DEEPCODE_HOOK_EVENTS,
  DEEPCODE_TO_CANONICAL_EVENT_NAMES,
} from "../../types/hooks.js";
import type { Logger } from "../../utils/logger.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";
import { isPlainObject } from "../../utils/type-guards.js";
import {
  capitalizedMatcherNames,
  isMatcherName,
  joinUnmatchableNameList,
  MATCHER_TOKEN_PATTERN,
  normalizeExactNamesMatcher,
} from "./hook-matcher-tool-names.js";
import { SettingsJsonHooks, type SettingsJsonHooksSpec } from "./settings-json-hooks.js";
import type { ToolHooksConverterConfig } from "./tool-hooks-converter.js";
import type { ToolHooksSettablePaths } from "./tool-hooks.js";

// DeepCode ignores `matcher` on UserPromptSubmit and Stop, and dispatches
// SubagentStop with no matcher input, so any matcher there other than a
// match-all would make the hook never fire.
// https://github.com/HKUDS/DeepCode/blob/v2.4.0/core/harness/hooks/events.py
// https://github.com/HKUDS/DeepCode/blob/v2.4.0/core/harness/hooks/engine.py
const DEEPCODE_NO_MATCHER_EVENTS: ReadonlySet<string> = new Set([
  "beforeSubmitPrompt",
  "stop",
  "subagentStop",
]);

// Events whose matcher DeepCode compares with the tool name. The others match
// a lifecycle value (SessionStart / SubagentStart source, SessionEnd reason,
// PreCompact / PostCompact trigger), which has no tool names to translate.
const DEEPCODE_TOOL_MATCHER_EVENTS: ReadonlySet<string> = new Set([
  "preToolUse",
  "postToolUse",
  "permissionRequest",
]);

// DeepCode matches `matcher` case-sensitively against its own lowercase tool
// names, while canonical matchers use Claude Code's capitalized names. An
// exact matcher (word characters and `|`) is compared by equality, so `Bash`
// never matches DeepCode's `bash`. A canonical name with several DeepCode
// counterparts expands to all of them: DeepCode registers `apply_patch` by
// default, which edits and creates files, so a guard on `Edit`, `Write` or
// `MultiEdit` also covers it. `web_search` and `notebook_edit` are built-in
// tools since DeepCode 2.5.0; MCP tools keep the canonical
// `mcp__<server>__<tool>` spelling. `Task` is Claude Code's former name of the
// subagent tool and is accepted on generate only.
// https://github.com/HKUDS/DeepCode/blob/v2.4.0/core/harness/tools/__init__.py
// https://github.com/HKUDS/DeepCode/blob/v2.5.0/core/harness/tools/__init__.py
// https://github.com/HKUDS/DeepCode/blob/v2.4.0/core/mcp/naming.py
const CANONICAL_TO_DEEPCODE_TOOL_NAMES: Readonly<Record<string, readonly string[]>> = {
  Bash: ["bash"],
  Read: ["read"],
  Write: ["write", "apply_patch"],
  Edit: ["edit", "apply_patch"],
  MultiEdit: ["edit", "apply_patch"],
  Grep: ["grep"],
  Glob: ["glob"],
  WebFetch: ["web_fetch"],
  WebSearch: ["web_search"],
  NotebookEdit: ["notebook_edit"],
  Agent: ["spawn_agent"],
  Task: ["spawn_agent"],
};

/** DeepCode tool names mapped back to the canonical name, for import. */
const DEEPCODE_TO_CANONICAL_TOOL_NAMES: Readonly<Record<string, string>> = {
  bash: "Bash",
  read: "Read",
  write: "Write",
  edit: "Edit",
  apply_patch: "Edit",
  grep: "Grep",
  glob: "Glob",
  web_fetch: "WebFetch",
  web_search: "WebSearch",
  notebook_edit: "NotebookEdit",
  spawn_agent: "Agent",
};

/**
 * DeepCode's exact-matcher form: alternatives compared by equality. A hyphen
 * makes it search the matcher as an unanchored regular expression instead.
 */
function isExactMatcher(matcher: string): boolean {
  return /^[A-Za-z0-9_|]+$/.test(matcher);
}

function uniqueAlternation(names: string[]): string {
  return [...new Set(names)].join("|");
}

/**
 * Rewrite the tool names of a matcher through a one-to-many map. An exact
 * matcher stays exact (`Edit|Write` → `edit|apply_patch|write`); in a regex,
 * a name with several counterparts becomes a non-capturing group, so the
 * alternation stays inside the surrounding expression (`^Edit$` →
 * `^(?:edit|apply_patch)$`).
 */
function rewriteMatcherNames({
  matcher,
  names,
}: {
  matcher: string;
  names: Readonly<Record<string, readonly string[]>>;
}): string {
  const lookup = (name: string): readonly string[] =>
    Object.hasOwn(names, name) ? (names[name] ?? [name]) : [name];
  if (isExactMatcher(matcher)) {
    return uniqueAlternation(matcher.split("|").flatMap((name) => [...lookup(name)]));
  }
  return matcher.replace(MATCHER_TOKEN_PATTERN, (token) => {
    if (!isMatcherName(token)) return token;
    const mapped = lookup(token);
    return mapped.length === 1 ? (mapped[0] ?? token) : `(?:${mapped.join("|")})`;
  });
}

function canonicalToDeepcodeMatcher({
  matcher,
  eventName,
  warn,
}: {
  matcher: string;
  eventName: string;
  warn: (message: string) => void;
}): string {
  if (!DEEPCODE_TOOL_MATCHER_EVENTS.has(eventName)) return normalizeExactNamesMatcher(matcher);
  // A list DeepCode already matched in part as a regex (`Edit, Write|mcp__srv`)
  // comes back as a group and stays a regex, so `mcp__srv__tool` keeps matching.
  const joined = joinUnmatchableNameList({ matcher, eventName });
  const translated = rewriteMatcherNames({
    matcher: joined.startsWith("(") ? joined : normalizeExactNamesMatcher(matcher),
    names: CANONICAL_TO_DEEPCODE_TOOL_NAMES,
  });
  const unmatched = capitalizedMatcherNames(translated);
  if (unmatched.length > 0) {
    warn(
      `DeepCode matches hook matchers case-sensitively against lowercase tool names, ` +
        `and ${unmatched.map((name) => quoteValueForWarning(name)).join(", ")} in the ` +
        `"${eventName}" matcher ${quoteValueForWarning(matcher)} has no DeepCode tool ` +
        `rulesync knows, so it is written as-is and will likely never match. ` +
        `Replace it with the lowercase name DeepCode uses for that tool, if it has one.`,
    );
  }
  return translated;
}

const APPLY_PATCH_TOOL = "apply_patch";

/**
 * Map a DeepCode matcher back to canonical tool names, undoing the
 * `apply_patch` expansion of generate so `Write` does not come back as
 * `Write|Edit`: in an exact matcher `apply_patch` is dropped when `write` or
 * `edit` is also listed (and read as `Edit` alone), and in a regex the
 * groups generate writes, `(?:write|apply_patch)` and `(?:edit|apply_patch)`,
 * collapse back to the one name.
 */
function deepcodeToCanonicalMatcher(matcher: string): string {
  const canonical = Object.fromEntries(
    Object.entries(DEEPCODE_TO_CANONICAL_TOOL_NAMES).map(([tool, name]) => [tool, [name]]),
  );
  if (isExactMatcher(matcher)) {
    const names = matcher.split("|");
    const coveredByFileTool = names.includes("write") || names.includes("edit");
    const kept = coveredByFileTool ? names.filter((name) => name !== APPLY_PATCH_TOOL) : names;
    return rewriteMatcherNames({ matcher: kept.join("|"), names: canonical });
  }
  const collapsed = matcher
    .replaceAll(`(?:write|${APPLY_PATCH_TOOL})`, "write")
    .replaceAll(`(?:edit|${APPLY_PATCH_TOOL})`, "edit");
  return rewriteMatcherNames({ matcher: collapsed, names: canonical });
}

// Only `command` handlers run; `timeout` is in seconds (the canonical unit).
// DeepCode runs hook commands through the user's shell with the session's
// working directory as cwd and documents no project-directory variable, so
// commands are written verbatim. `statusMessage` is read on command hooks.
// `async: true` runs fire-and-forget since DeepCode 2.5.0; 2.4.0 and earlier
// skip such a hook, which generate warns about (see `adjustGeneratedHooks`).
// https://github.com/HKUDS/DeepCode/blob/v2.4.0/core/harness/hooks/discovery.py
// https://github.com/HKUDS/DeepCode/blob/v2.5.0/core/harness/hooks/discovery.py
const DEEPCODE_CONVERTER_CONFIG: ToolHooksConverterConfig = {
  supportedEvents: DEEPCODE_HOOK_EVENTS,
  canonicalToToolEventNames: CANONICAL_TO_DEEPCODE_EVENT_NAMES,
  toolToCanonicalEventNames: DEEPCODE_TO_CANONICAL_EVENT_NAMES,
  projectDirVar: "",
  noMatcherEvents: DEEPCODE_NO_MATCHER_EVENTS,
  supportedHookTypes: new Set(["command"]),
  booleanPassthroughFields: [{ canonical: "async", tool: "async", commandOnly: true }],
  stringPassthroughFields: [
    { canonical: "statusMessage", tool: "statusMessage", commandOnly: true },
  ],
  matcherTranslation: {
    toTool: canonicalToDeepcodeMatcher,
    toCanonical: deepcodeToCanonicalMatcher,
  },
};

const DEEPCODE_SPEC: SettingsJsonHooksSpec = {
  displayName: "DeepCode",
  overrideKey: "deepcode",
  converterConfig: DEEPCODE_CONVERTER_CONFIG,
};

/**
 * DeepCode (HKUDS) user hooks.
 *
 * Hooks live under the top-level `hooks` key of `~/.deepcode/hooks.json`, in
 * the Claude-Code shape. DeepCode always runs the user's hooks. Rulesync
 * writes this file only (global mode): DeepCode's project hooks
 * (`.deepcode/hooks.json` and `.claude/settings.json`) run only once approved,
 * and the `claudecode` target already writes `.claude/settings.json`, so a
 * second project file would run every hook twice. Generation merges the
 * `hooks` key into the file (see `SHARED_CONFIG_OWNERSHIP`) instead of
 * overwriting it.
 *
 * @see https://github.com/HKUDS/DeepCode/blob/v2.4.0/core/harness/hooks/discovery.py
 * @see https://github.com/HKUDS/DeepCode/blob/v2.5.0/docs/guide/security.md
 */
export class DeepcodeHooks extends SettingsJsonHooks {
  static override getSpec(): SettingsJsonHooksSpec {
    return DEEPCODE_SPEC;
  }

  static override getSettablePaths(_options: { global?: boolean } = {}): ToolHooksSettablePaths {
    // Global-only: the processor supplies the home directory as outputRoot.
    return { relativeDirPath: DEEPCODE_DIR, relativeFilePath: DEEPCODE_HOOKS_FILE_NAME };
  }

  /** Warn about `async` hooks, which DeepCode 2.4.0 and earlier skip. The map is unchanged. */
  static override adjustGeneratedHooks({
    hooks,
    logger,
  }: {
    hooks: Record<string, unknown[]>;
    logger?: Logger;
  }): Record<string, unknown[]> {
    const asyncEvents = Object.entries(hooks)
      .filter(([, groups]) =>
        groups.some(
          (group) =>
            isPlainObject(group) &&
            Array.isArray(group.hooks) &&
            group.hooks.some((hook) => isPlainObject(hook) && hook.async === true),
        ),
      )
      .map(([eventName]) => eventName);
    if (asyncEvents.length > 0) {
      logger?.warn(
        `DeepCode hooks: the async hook(s) on ${asyncEvents.map((name) => quoteValueForWarning(name)).join(", ")} run fire-and-forget only in DeepCode 2.5.0 and later; DeepCode 2.4.0 and earlier skip them.`,
      );
    }
    return hooks;
  }
}
