import { KIMCHI_DIR, KIMCHI_HOOKS_FILE_NAME } from "../../constants/kimchi-paths.js";
import {
  CANONICAL_TO_KIMCHI_EVENT_NAMES,
  KIMCHI_HOOK_EVENTS,
  KIMCHI_MATCHER_HOOK_EVENTS,
  KIMCHI_TO_CANONICAL_EVENT_NAMES,
} from "../../types/hooks.js";
import type { Logger } from "../../utils/logger.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";
import { replaceMatcherNames } from "./hook-matcher-tool-names.js";
import { SettingsJsonHooks, type SettingsJsonHooksSpec } from "./settings-json-hooks.js";
import type { ToolHooksConverterConfig } from "./tool-hooks-converter.js";
import type { ToolHooksSettablePaths } from "./tool-hooks.js";

const KIMCHI_NO_MATCHER_EVENTS: ReadonlySet<string> = new Set(
  KIMCHI_HOOK_EVENTS.filter((event) => !KIMCHI_MATCHER_HOOK_EVENTS.includes(event)),
);

const KIMCHI_TOOL_EVENTS: ReadonlySet<string> = new Set([
  "preToolUse",
  "postToolUse",
  "postToolUseFailure",
]);

// Kimchi tests a matcher against its own tool name and against that name with
// the first letter capitalized, so `Bash`, `Read`, `Edit`, `Write`, `Grep` and
// `Agent` match as they are. These tools are named differently there.
// https://github.com/getkimchi/kimchi/blob/v1.70.1/src/extensions/hook-adapters/adapter.ts
const CANONICAL_TO_KIMCHI_TOOL_NAMES: Readonly<Record<string, string>> = {
  Glob: "Find",
  WebFetch: "Web_fetch",
  WebSearch: "Web_search",
  Task: "Agent",
};

const KIMCHI_TO_CANONICAL_TOOL_NAMES: Readonly<Record<string, string>> = {
  bash: "Bash",
  read: "Read",
  edit: "Edit",
  write: "Write",
  grep: "Grep",
  find: "Glob",
  Find: "Glob",
  web_fetch: "WebFetch",
  Web_fetch: "WebFetch",
  web_search: "WebSearch",
  Web_search: "WebSearch",
};

/**
 * Kimchi hook objects carry `command` (`commandWindows` on Windows), `async`
 * and `timeout` (seconds, 60 by default); any type other than `command` is
 * ignored. Hooks run with the project as the working directory and Kimchi
 * exports no project-directory variable, so commands are written verbatim.
 *
 * @see https://github.com/getkimchi/kimchi/blob/v1.70.1/src/extensions/hook-adapters/discovery.ts
 */
const KIMCHI_CONVERTER_CONFIG: ToolHooksConverterConfig = {
  supportedEvents: KIMCHI_HOOK_EVENTS,
  canonicalToToolEventNames: CANONICAL_TO_KIMCHI_EVENT_NAMES,
  toolToCanonicalEventNames: KIMCHI_TO_CANONICAL_EVENT_NAMES,
  projectDirVar: "",
  noMatcherEvents: KIMCHI_NO_MATCHER_EVENTS,
  supportedHookTypes: new Set(["command"]),
  booleanPassthroughFields: [{ canonical: "async", tool: "async", commandOnly: true }],
  stringPassthroughFields: [
    { canonical: "commandWindows", tool: "commandWindows", commandOnly: true },
  ],
  matcherTranslation: {
    toTool: ({ matcher, eventName, warn }) => {
      if (eventName === "sessionStart" && /\bclear\b/.test(matcher)) {
        warn(
          `Kimchi has no "clear" session source: a session started by clearing the old one is "startup" there, ` +
            `so "clear" in the "sessionStart" matcher ${quoteValueForWarning(matcher)} never matches.`,
        );
      }
      if (!KIMCHI_TOOL_EVENTS.has(eventName)) return matcher;
      if (/mcp__/i.test(matcher)) {
        warn(
          `Kimchi names MCP tools "<server>_<tool>" and by default calls them through its one "mcp" tool, ` +
            `so the "${eventName}" matcher ${quoteValueForWarning(matcher)} does not match them and the hook ` +
            `does not run for those tools. Match "mcp" in a kimchi.hooks override to cover the calls made through it.`,
        );
      }
      return replaceMatcherNames(matcher, CANONICAL_TO_KIMCHI_TOOL_NAMES);
    },
    toCanonical: (matcher, { eventName }) =>
      KIMCHI_TOOL_EVENTS.has(eventName)
        ? replaceMatcherNames(matcher, KIMCHI_TO_CANONICAL_TOOL_NAMES)
        : matcher,
  },
  // Kimchi tests a matcher as `^(?:...)$`.
  joinsUnmatchableNameLists: true,
};

const KIMCHI_SPEC: SettingsJsonHooksSpec = {
  displayName: "Kimchi",
  overrideKey: "kimchi",
  converterConfig: KIMCHI_CONVERTER_CONFIG,
};

/**
 * Kimchi hooks, project scope only.
 *
 * Kimchi reads the Claude-Code-shaped `hooks` key of `.kimchi/hooks.json` in
 * the working directory (and of the personal `.kimchi/hooks.local.json`, which
 * rulesync leaves alone) once the folder is trusted, and runs those hooks by
 * default. There is no user file. `disableAllHooks` may sit beside `hooks`, so
 * generation merges the key into the file instead of overwriting it.
 *
 * `docs/project-trust.md` names the file; its format is only in the source.
 *
 * @see https://github.com/getkimchi/kimchi/blob/v1.70.1/docs/project-trust.md#gated-readers
 * @see https://github.com/getkimchi/kimchi/blob/v1.70.1/src/extensions/kimchi-hooks/definition.ts
 */
export class KimchiHooks extends SettingsJsonHooks {
  static override getSpec(): SettingsJsonHooksSpec {
    return KIMCHI_SPEC;
  }

  static override getSettablePaths(_options: { global?: boolean } = {}): ToolHooksSettablePaths {
    return { relativeDirPath: KIMCHI_DIR, relativeFilePath: KIMCHI_HOOKS_FILE_NAME };
  }

  /**
   * Kimchi does not set `CLAUDE_PROJECT_DIR`, and a hook that fails to start does
   * not block anything, so a guard spelled with it would go quiet. The map is
   * unchanged.
   */
  static override adjustGeneratedHooks({
    hooks,
    logger,
  }: {
    hooks: Record<string, unknown[]>;
    logger?: Logger;
  }): Record<string, unknown[]> {
    if (JSON.stringify(hooks).includes("CLAUDE_PROJECT_DIR")) {
      logger?.warn(
        `Kimchi hooks: a command uses CLAUDE_PROJECT_DIR, which Kimchi does not set, so the hook fails without blocking. ` +
          `Hooks run in the project directory: use a path relative to it.`,
      );
    }
    return hooks;
  }
}
