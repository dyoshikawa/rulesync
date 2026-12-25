import { QODER_DIR, QODER_SETTINGS_FILE_NAME } from "../../constants/qoder-paths.js";
import {
  CANONICAL_TO_QODER_EVENT_NAMES,
  type HooksConfig,
  QODER_HOOK_EVENTS,
  type HookType,
  QODER_TO_CANONICAL_EVENT_NAMES,
} from "../../types/hooks.js";
import type { Logger } from "../../utils/logger.js";
import {
  overrideHooksOf,
  SettingsJsonHooks,
  type SettingsJsonHooksSpec,
} from "./settings-json-hooks.js";
import type { ToolHooksConverterConfig } from "./tool-hooks-converter.js";
import type { ToolHooksFromRulesyncHooksParams, ToolHooksSettablePaths } from "./tool-hooks.js";

// Events the Qoder Event Reference documents without a matcher. TaskCreated,
// TaskCompleted and TeammateIdle are listed by name only, so they follow
// Claude Code, whose event set Qoder mirrors.
// https://docs.qoder.com/en/cli/hooks
const QODER_NO_MATCHER_EVENTS: ReadonlySet<string> = new Set([
  "beforeSubmitPrompt",
  "stop",
  "cwdChanged",
  "worktreeCreate",
  "worktreeRemove",
  "taskCreated",
  "taskCompleted",
  "teammateIdle",
]);

// Qoder documents `tools` and `maxTurns` on `agent` hooks only: a `prompt`
// hook is a single LLM call with no tools or turns.
// https://docs.qoder.com/cli/hooks
const QODER_AGENT_HOOK_TYPES: ReadonlySet<HookType> = new Set(["agent"]);

const QODER_CONVERTER_CONFIG: ToolHooksConverterConfig = {
  supportedEvents: QODER_HOOK_EVENTS,
  canonicalToToolEventNames: CANONICAL_TO_QODER_EVENT_NAMES,
  toolToCanonicalEventNames: QODER_TO_CANONICAL_EVENT_NAMES,
  // `QODER_PROJECT_DIR` is exported into every hook subprocess.
  projectDirVar: "$QODER_PROJECT_DIR",
  prefixDotRelativeCommandsOnly: true,
  noMatcherEvents: QODER_NO_MATCHER_EVENTS,
  // Qoder documents the `command`, `http`, `prompt` and `agent` handler types
  // (no `mcp_tool`); prompt and agent hooks take an optional `model`.
  supportedHookTypes: new Set(["command", "http", "prompt", "agent"]),
  emitsPromptModel: true,
  stringPassthroughFields: [
    // The conditional filter (`"ToolName"` / `"ToolName(arg_pattern)"`).
    { canonical: "if", tool: "if" },
    // The spinner / status-line label shown while the hook runs.
    { canonical: "statusMessage", tool: "statusMessage" },
    // Command hooks: the interpreter, `"bash"` or `"powershell"`.
    { canonical: "shell", tool: "shell", commandOnly: true },
    // Command hooks with `asyncRewake`: the prefix of the injected system
    // message and the one-line summary, which Qoder caps at 300 characters.
    // Both apply to `asyncRewake` hooks only, so a value without it warns.
    {
      canonical: "rewakeMessage",
      tool: "rewakeMessage",
      commandOnly: true,
      onlyWithFlag: "asyncRewake",
    },
    {
      canonical: "rewakeSummary",
      tool: "rewakeSummary",
      commandOnly: true,
      maxLength: 300,
      collapseWhitespaceForLength: true,
      onlyWithFlag: "asyncRewake",
    },
  ],
  booleanPassthroughFields: [
    { canonical: "once", tool: "once" },
    { canonical: "async", tool: "async", commandOnly: true },
    { canonical: "asyncRewake", tool: "asyncRewake", commandOnly: true },
  ],
  // Command hooks: the exec form (an argv array; no shell is involved).
  // Agent hooks: the verifier sub-agent's tool allow-list.
  arrayPassthroughFields: [
    { canonical: "args", tool: "args", commandOnly: true },
    { canonical: "tools", tool: "tools", hookTypes: QODER_AGENT_HOOK_TYPES },
  ],
  // Agent hooks: the verifier sub-agent's turn limit (50 upstream).
  numberPassthroughFields: [
    { canonical: "maxTurns", tool: "maxTurns", hookTypes: QODER_AGENT_HOOK_TYPES },
  ],
  // Command hooks: extra environment variables merged into the subprocess.
  recordPassthroughFields: [{ canonical: "env", tool: "env", commandOnly: true }],
  // Matcher groups take `sequential` (run the matching synchronous hooks in
  // order) and `async` (run them in the background; a command hook's own
  // `async` overrides it).
  // https://docs.qoder.com/cli/hooks-reference
  matcherGroupFlags: { sequential: true, async: true },
  // Qoder tests `matcher` as an unanchored regex.
  // https://docs.qoder.com/cli/hooks-reference
  joinsUnmatchableNameLists: true,
};

/**
 * The longest wait Qoder gives `QueryEnd` hooks, in seconds: they share a
 * 5-second wait by default, and `timeout` raises it to at most 15 seconds.
 * https://docs.qoder.com/cli/hooks-reference
 */
const QODER_QUERY_END_MAX_TIMEOUT_SECONDS = 15;

const QODER_SPEC: SettingsJsonHooksSpec = {
  displayName: "Qoder",
  overrideKey: "qoder",
  converterConfig: QODER_CONVERTER_CONFIG,
};

/**
 * Qoder lifecycle hooks.
 *
 * Hooks live under the top-level `hooks` key of `.qoder/settings.json`
 * (project) and `~/.qoder/settings.json` (user) in the Claude-Code shape:
 * `{ "<Event>": [{ "matcher"?: "...", "hooks": [{ "type": "command",
 * "command": "...", "timeout"?: <seconds> }] }] }`. Qoder also merges
 * `.qoder/settings.local.json`, which rulesync leaves to the user. The file
 * holds settings rulesync does not own, so generation merges the `hooks` key
 * into it (see `SHARED_CONFIG_OWNERSHIP`) instead of overwriting the file.
 *
 * @see https://docs.qoder.com/en/cli/hooks
 * @see https://docs.qoder.com/en/cli/hooks-reference
 */
export class QoderHooks extends SettingsJsonHooks {
  static override getSpec(): SettingsJsonHooksSpec {
    return QODER_SPEC;
  }

  /** The user-level config directory; Qoder CN reads `~/.qoder-cn/`. */
  protected static readonly globalConfigDir: string = QODER_DIR;

  static override async fromRulesyncHooks(
    params: ToolHooksFromRulesyncHooksParams & { global?: boolean; logger?: Logger },
  ): Promise<SettingsJsonHooks> {
    // Qoder CLI honors a blocking `PreModelSwitch` result (exit 2 or
    // `decision: "block"`) since 1.2.5; older versions run the hook but ignore
    // the result, so a model-policy hook would silently not hold there.
    // A `preModelSwitch` in the `qoder` override block replaces the shared
    // one and was written for Qoder on purpose, so it is not warned about.
    // Source: the `hook-config` skill bundled in `@qoder-ai/qodercli` 1.2.5+
    // (the Qoder CN CLI ships the same text); the online hooks reference lags behind.
    const config = params.rulesyncHooks.getJson();
    const preModelSwitch = config.hooks?.preModelSwitch;
    const override = overrideHooksOf({ config, overrideKey: this.getSpec().overrideKey });
    const overridden = (override?.preModelSwitch ?? override?.PreModelSwitch) !== undefined;
    if (preModelSwitch && preModelSwitch.length > 0 && !overridden) {
      params.logger?.warn(
        "Qoder needs CLI 1.2.5 or later for a preModelSwitch hook to block the model switch; older versions run the hook but ignore its result.",
      );
    }
    this.warnAboutLongQueryEndTimeouts({ config, logger: params.logger });
    return super.fromRulesyncHooks(params);
  }

  /**
   * Warn when a `queryEnd` hook asks for more than the 15 seconds Qoder gives
   * all `QueryEnd` hooks together. The value is still written; Qoder caps it.
   */
  private static warnAboutLongQueryEndTimeouts({
    config,
    logger,
  }: {
    config: HooksConfig;
    logger?: Logger;
  }): void {
    // The override block replaces the shared event, under either name.
    const override = overrideHooksOf({ config, overrideKey: this.getSpec().overrideKey });
    const overrideQueryEnd = override?.queryEnd ?? override?.QueryEnd;
    const queryEnd = Array.isArray(overrideQueryEnd) ? overrideQueryEnd : config.hooks?.queryEnd;
    const longest = Math.max(
      0,
      ...(queryEnd ?? []).map((def) => (typeof def.timeout === "number" ? def.timeout : 0)),
    );
    if (longest > QODER_QUERY_END_MAX_TIMEOUT_SECONDS) {
      logger?.warn(
        `Qoder gives queryEnd hooks at most ${QODER_QUERY_END_MAX_TIMEOUT_SECONDS} seconds in total ` +
          `(5 by default), so a timeout of ${longest} seconds is cut to ` +
          `${QODER_QUERY_END_MAX_TIMEOUT_SECONDS}.`,
      );
    }
  }

  static override getSettablePaths({
    global = false,
  }: { global?: boolean } = {}): ToolHooksSettablePaths {
    // The user file mirrors the project one under the home directory, which
    // the processor supplies as outputRoot in global mode.
    return {
      relativeDirPath: global ? this.globalConfigDir : QODER_DIR,
      relativeFilePath: QODER_SETTINGS_FILE_NAME,
    };
  }
}
