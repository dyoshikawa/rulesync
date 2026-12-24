import { CLAUDECODE_DIR, CLAUDECODE_SETTINGS_FILE_NAME } from "../../constants/claudecode-paths.js";
import {
  CLAUDE_HOOK_EVENTS,
  CLAUDE_TO_CANONICAL_EVENT_NAMES,
  CANONICAL_TO_CLAUDE_EVENT_NAMES,
  type HookEvent,
  type HookType,
} from "../../types/hooks.js";
import { getClaudecodeRelativeDirPath } from "../../utils/claudecode-config-dir.js";
import { CLAUDE_SETTINGS_SHARED_FILE_KEY } from "../shared/shared-config-gateway.js";
import { SettingsJsonHooks, type SettingsJsonHooksSpec } from "./settings-json-hooks.js";
import type { ToolHooksConverterConfig } from "./tool-hooks-converter.js";
import type { ToolHooksSettablePaths } from "./tool-hooks.js";

const CLAUDE_NO_MATCHER_EVENTS: ReadonlySet<string> = new Set([
  "worktreeCreate",
  "worktreeRemove",
  "messageDisplay",
  // Documented as firing on every occurrence with no tool/argument matcher.
  // @see https://code.claude.com/docs/en/hooks#hook-events
  "postToolBatch",
  "taskCreated",
  "taskCompleted",
  "teammateIdle",
  "cwdChanged",
  "beforeSubmitPrompt",
  "stop",
]);

/**
 * Events whose hooks ignore `onFailure`: exit code 2 there sends Claude back to
 * keep working, and Claude cannot repair a hook that will not run.
 * @see https://code.claude.com/docs/en/hooks#block-the-action-when-a-hook-fails
 */
const CLAUDE_ON_FAILURE_IGNORED_EVENTS: ReadonlySet<string> = new Set([
  "stop",
  "subagentStop",
  "taskCompleted",
  "teammateIdle",
]);

const CLAUDE_TOOL_HOOK_TYPES: ReadonlySet<HookType> = new Set(["command", "http", "mcp_tool"]);

/**
 * Events on which Claude Code runs fewer than all five handler types. A hook
 * of another type is skipped with a warning on generate, since Claude Code
 * skips an agent hook on `PermissionRequest` and does not run prompt/agent
 * hooks on the events listed with `command`/`http`/`mcp_tool` (except
 * `PreSkillShellCommand`, see {@link CLAUDE_FAIL_CLOSED_EVENTS}). Events not
 * listed here (PreToolUse, PostToolUse, Stop, UserPromptSubmit, ...) accept all
 * five.
 * @see https://code.claude.com/docs/en/hooks#prompt-based-hooks
 */
const CLAUDE_EVENT_HOOK_TYPES: Readonly<Partial<Record<HookEvent, ReadonlySet<HookType>>>> = {
  permissionRequest: new Set(["command", "http", "mcp_tool", "prompt"]),
  configChange: CLAUDE_TOOL_HOOK_TYPES,
  cwdChanged: CLAUDE_TOOL_HOOK_TYPES,
  directoryAdded: CLAUDE_TOOL_HOOK_TYPES,
  elicitation: CLAUDE_TOOL_HOOK_TYPES,
  elicitationResult: CLAUDE_TOOL_HOOK_TYPES,
  fileChanged: CLAUDE_TOOL_HOOK_TYPES,
  instructionsLoaded: CLAUDE_TOOL_HOOK_TYPES,
  messageDisplay: CLAUDE_TOOL_HOOK_TYPES,
  notification: CLAUDE_TOOL_HOOK_TYPES,
  postCompact: CLAUDE_TOOL_HOOK_TYPES,
  postModelSwitch: CLAUDE_TOOL_HOOK_TYPES,
  preCompact: CLAUDE_TOOL_HOOK_TYPES,
  preModelSwitch: CLAUDE_TOOL_HOOK_TYPES,
  preSkillShellCommand: CLAUDE_TOOL_HOOK_TYPES,
  sessionEnd: CLAUDE_TOOL_HOOK_TYPES,
  stopCancelled: CLAUDE_TOOL_HOOK_TYPES,
  stopFailure: CLAUDE_TOOL_HOOK_TYPES,
  subagentStart: CLAUDE_TOOL_HOOK_TYPES,
  worktreeCreate: CLAUDE_TOOL_HOOK_TYPES,
  worktreeRemove: CLAUDE_TOOL_HOOK_TYPES,
  setup: new Set(["command"]),
  sessionStart: new Set(["command", "mcp_tool"]),
};

/**
 * On `PreSkillShellCommand`, Claude Code "can't run" a prompt or agent hook and
 * "blocks each command the hook matches". Skipping such a hook would let every
 * injected skill shell command run unchecked (`PreToolUse` does not fire for
 * them), so it is emitted with a warning instead.
 * @see https://code.claude.com/docs/en/hooks#preskillshellcommand
 */
const CLAUDE_FAIL_CLOSED_EVENTS: ReadonlySet<string> = new Set(["preSkillShellCommand"]);

const CLAUDE_CONVERTER_CONFIG: ToolHooksConverterConfig = {
  supportedEvents: CLAUDE_HOOK_EVENTS,
  canonicalToToolEventNames: CANONICAL_TO_CLAUDE_EVENT_NAMES,
  toolToCanonicalEventNames: CLAUDE_TO_CANONICAL_EVENT_NAMES,
  projectDirVar: "$CLAUDE_PROJECT_DIR",
  prefixDotRelativeCommandsOnly: true,
  noMatcherEvents: CLAUDE_NO_MATCHER_EVENTS,
  // All five documented Claude Code handler types round-trip faithfully:
  // the shared converter carries each type's payload fields (`url`/`headers`/
  // `allowedEnvVars` for http, `server`/`tool`/`input` for mcp_tool, `model`
  // for prompt/agent). https://code.claude.com/docs/en/hooks
  supportedHookTypes: new Set(["command", "prompt", "http", "mcp_tool", "agent"]),
  eventHookTypes: CLAUDE_EVENT_HOOK_TYPES,
  failClosedEventHookTypeEvents: CLAUDE_FAIL_CLOSED_EVENTS,
  // Claude Code documents a per-hook `model` selector on prompt/agent hooks.
  emitsPromptModel: true,
  // Claude Code's tool-event `if` condition (a single permission rule) is
  // Claude-Code-specific and round-trips as an opaque string.
  // https://code.claude.com/docs/en/hooks
  stringPassthroughFields: [
    { canonical: "if", tool: "if" },
    // Common to every handler type: the spinner label shown while it runs.
    { canonical: "statusMessage", tool: "statusMessage" },
    // Command hooks: the interpreter, `"bash"` or `"powershell"`.
    { canonical: "shell", tool: "shell", commandOnly: true },
  ],
  // `once` is common to every handler type (honored in skill frontmatter only,
  // but accepted everywhere); `async` / `asyncRewake` are command-hook flags,
  // and `continueOnBlock` feeds a blocking hook's reason back to the model.
  // https://code.claude.com/docs/en/hooks
  booleanPassthroughFields: [
    { canonical: "once", tool: "once" },
    { canonical: "async", tool: "async", commandOnly: true },
    { canonical: "asyncRewake", tool: "asyncRewake", commandOnly: true },
    { canonical: "continueOnBlock", tool: "continueOnBlock" },
  ],
  // Claude Code v2.1.295+ spells the canonical `failClosed` as
  // `onFailure: "block"` on `command` and `http` hooks (and on `mcp_tool`
  // hooks since v2.1.328), making a hook that cannot start, errors, times out
  // or returns invalid output act like exit code 2. An explicit `false` is
  // written as `"continue"`, because a hook without the field can block too: an
  // `mcp_tool` hook that lost its server (v2.1.353), and a shell-form command
  // hook on Windows without Git Bash. The field has
  // no effect on Stop, SubagentStop, TaskCompleted and TeammateIdle hooks, so
  // a `true` there is dropped with a warning; the same goes for background
  // command hooks that set `async` or `asyncRewake`.
  // https://code.claude.com/docs/en/hooks#block-the-action-when-a-hook-fails
  keywordPassthroughFields: [
    {
      canonical: "failClosed",
      tool: "onFailure",
      trueValue: "block",
      falseValue: "continue",
      writesFalseValue: true,
      hookTypes: new Set(["command", "http", "mcp_tool"]),
      ignoredEvents: CLAUDE_ON_FAILURE_IGNORED_EVENTS,
      ignoredWhenFlags: ["async", "asyncRewake"],
    },
  ],
  // Command hooks: the exec form. With `args` present, `command` is resolved as
  // an executable and spawned directly, so no shell is involved and a path
  // never needs quoting.
  arrayPassthroughFields: [{ canonical: "args", tool: "args", commandOnly: true }],
};

const CLAUDE_SPEC: SettingsJsonHooksSpec = {
  displayName: "Claude",
  overrideKey: "claudecode",
  converterConfig: CLAUDE_CONVERTER_CONFIG,
};

export class ClaudecodeHooks extends SettingsJsonHooks {
  static override getSpec(): SettingsJsonHooksSpec {
    return CLAUDE_SPEC;
  }

  static override getSettablePaths({ global }: { global?: boolean } = {}): ToolHooksSettablePaths {
    // Both scopes use `.claude/settings.json` (under the project or the home
    // directory); `CLAUDE_CONFIG_DIR` relocates the global one.
    return {
      relativeDirPath: getClaudecodeRelativeDirPath({ global, relativeDirPath: CLAUDECODE_DIR }),
      relativeFilePath: CLAUDECODE_SETTINGS_FILE_NAME,
    };
  }

  /**
   * Every Claude-shaped settings file rulesync writes for Claude Code — the
   * project and user `settings.json` and the plugin bundle's `hooks.json` — is
   * declared under the one Claude key in `SHARED_CONFIG_OWNERSHIP`.
   */
  static override getSharedFileKey(_paths: ToolHooksSettablePaths): string {
    return CLAUDE_SETTINGS_SHARED_FILE_KEY;
  }

  static override supportsPreserveUnowned(): boolean {
    return true;
  }
}
