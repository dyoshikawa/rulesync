import { invertRecord } from "../utils/own-lookup.js";
import * as v from "../utils/valibot.js";

/**
 * Control characters that must be stripped from command and matcher fields
 * before embedding in generated code.
 */
export const CONTROL_CHARS = ["\n", "\r", "\0"] as const;

/** Remove every {@link CONTROL_CHARS} character from a value. */
export function stripControlChars(value: string): string {
  let stripped = value;
  for (const char of CONTROL_CHARS) {
    stripped = stripped.replaceAll(char, "");
  }
  return stripped;
}

/**
 * The canonical events a `CANONICAL_TO_<TOOL>_EVENT_NAMES` map covers, in the
 * map's order, so a tool's supported events are written down once. The map
 * itself is checked against {@link HookEvent} with `satisfies`.
 */
function eventsOf(map: Readonly<Record<string, string>>): readonly HookEvent[] {
  return Object.keys(map) as HookEvent[];
}

/**
 * A string that must not contain newline (\n), carriage return (\r), or NUL (\0) characters.
 * Used for command and matcher fields that are embedded in generated code.
 */
const hasControlChars = (val: string): boolean => CONTROL_CHARS.some((char) => val.includes(char));
export const safeString = v.pipe(
  v.string(),
  v.check(
    (value) => !hasControlChars(value),
    "must not contain newline, carriage return, or NUL characters",
  ),
);

/**
 * All canonical hook types — the union of the `type` values accepted by every
 * supported tool:
 * - `command` — universal (Claude Code, Codex CLI, Qwen Code, Cursor, …)
 * - `prompt` — Claude Code, Codex CLI, Qwen Code, Copilot CLI, Cursor, Devin, Grok Build
 * - `http` — Claude Code, Qwen Code, Copilot CLI, Grok Build
 * - `agent` — Claude Code, Codex CLI
 * - `mcp_tool` — Claude Code
 * - `function` — Qwen Code (internal Skill-system executor)
 * - `model` — JetBrains Junie (in-process model selection on `ModelResolve`)
 */
export const HOOK_TYPES = [
  "command",
  "prompt",
  "http",
  "agent",
  "mcp_tool",
  "function",
  "model",
] as const;

/** All canonical hook types. */
export type HookType = (typeof HOOK_TYPES)[number];

/**
 * One choice offered by a Kiro `confirm` prompt: `run` decides whether picking
 * it executes the hook command. The prompt text is written back into JSON,
 * never embedded in generated code, so it is a plain string.
 */
const HookConfirmOptionSchema = v.looseObject({
  id: v.string(),
  label: v.string(),
  run: v.boolean(),
});

/**
 * Kiro's confirmation prompt shown before a `Stop`-trigger command hook runs.
 * `confirmCommand` (optional, inside the block) names a command whose JSON
 * stdout drives the prompt at run time: `{ "skip": true }` suppresses it, a
 * replacement `question` / `options` object overrides the static prompt, and
 * on failure or timeout the static prompt is used. Stored verbatim: Kiro is
 * the only consumer, and it owns the shape.
 * https://kiro.dev/docs/hooks/
 */
export const HookConfirmSchema = v.looseObject({
  question: v.string(),
  options: v.array(HookConfirmOptionSchema),
  confirmCommand: v.optional(safeString),
});

export type HookConfirm = v.InferOutput<typeof HookConfirmSchema>;

/**
 * The session types a Kiro `SessionStart` / `SessionEnd` hook can run in.
 * https://kiro.dev/docs/hooks/types/#select-sessions-for-session-start-and-session-end-hooks
 */
export const HookSessionTypesSchema = v.pipe(
  v.array(v.picklist(["main", "subagent", "workflow_step"])),
  v.minLength(1),
);

export type HookSessionTypes = v.InferOutput<typeof HookSessionTypesSchema>;

/**
 * Canonical hook definition.
 * Used in .rulesync/hooks.jsonc and mapped to tool-specific formats.
 */
export const HookDefinitionSchema = v.looseObject({
  command: v.optional(safeString),
  type: v.optional(v.picklist(HOOK_TYPES)),
  // Qwen Code: target URL for `http` hooks (the hook POSTs JSON to this URL).
  // https://github.com/QwenLM/qwen-code/blob/main/docs/users/features/hooks.md
  url: v.optional(safeString),
  timeout: v.optional(v.number()),
  // Kiro CLI caches successful hook results for this many seconds. Zero
  // disables caching; AgentSpawn hooks ignore the setting upstream.
  // https://kiro.dev/docs/cli/hooks/
  cacheTtl: v.optional(v.pipe(v.number(), v.minValue(0))),
  matcher: v.optional(safeString),
  // Kiro IDE: whether the hook is active. Kiro writes `enabled` on every hook
  // entry and defaults it to `true`; without a canonical home, importing a
  // deliberately disabled hook and regenerating would silently switch it back
  // on. The Kiro IDE emitter and the per-hook `enabled` fields of ZCode,
  // Cortex Code, Zero and Qwen Code read and write it; other targets warn and
  // emit the hook as active.
  // https://kiro.dev/docs/hooks/
  enabled: v.optional(v.boolean()),
  // Kiro: a confirmation prompt (`question` + `options[{ id, label, run }]`,
  // optionally driven at run time by a nested `confirmCommand`) shown before a
  // `Stop`-trigger command hook runs. Forwarded verbatim by the standalone
  // Kiro hooks emitter and round-tripped on import; no other target has an
  // equivalent.
  // https://kiro.dev/docs/hooks/
  confirm: v.optional(HookConfirmSchema),
  // Kiro: the session types a `sessionStart` / `sessionEnd` hook runs in,
  // written as the object matcher `{ "session_type": [...] }`. Without it Kiro
  // runs such a hook in main sessions only (CLI 3.12.0+, IDE 1.7.76+). The
  // values are checked because one unknown value makes Kiro skip every hook in
  // the file.
  // https://kiro.dev/docs/hooks/types/
  sessionTypes: v.optional(HookSessionTypesSchema),
  prompt: v.optional(safeString),
  loop_limit: v.optional(v.nullable(v.number())),
  name: v.optional(safeString),
  description: v.optional(safeString),
  // Cursor: when true, a hook failure (crash, timeout, invalid JSON) blocks the
  // action instead of allowing it through. https://cursor.com/docs/hooks
  failClosed: v.optional(v.boolean()),
  // Factory Droid: an extra regex filter applied to the shell command string of
  // an `Execute` matcher group, e.g. `"^git "`. It belongs to the matcher group
  // rather than to a single hook, but is stored per definition so it survives
  // the canonical, flat list of definitions.
  // https://docs.factory.com/harness/hooks
  commandRegex: v.optional(safeString),
  // Qwen Code, Tabnine and Qoder: when true, the hooks within this matcher
  // group run sequentially instead of in parallel (the default). Stored
  // per-definition so it can be round-tripped through the canonical, flat list
  // of definitions; a group is written sequential when any of its definitions
  // asks for it.
  // https://github.com/QwenLM/qwen-code/blob/main/docs/users/features/hooks.md
  // https://docs.qoder.com/cli/hooks-reference
  sequential: v.optional(v.boolean()),
  // Qwen Code per-hook fields (PR https://github.com/QwenLM/qwen-code/pull/2827).
  // Command hooks: `async` runs the command in the background without blocking
  // (Qoder also has a matcher-group `async`, which carries it for its other
  // hook types and which a command hook's own `async` overrides);
  // `env` supplies extra environment variables to the subprocess; `shell`
  // selects the interpreter (`"bash"` | `"powershell"`).
  async: v.optional(v.boolean()),
  // Map/string values use `safeString` so control characters (newline/CR/NUL)
  // can't ride into a generated shell env var or HTTP header (header-splitting
  // shape), consistent with how `command`/`url` are guarded.
  env: v.optional(v.record(v.string(), safeString)),
  // Only Claude Code and Qwen Code expose an interpreter selector, and both
  // restrict it to the same two values, so the field is a closed enum.
  // https://code.claude.com/docs/en/hooks
  shell: v.optional(v.picklist(["bash", "powershell"])),
  // `statusMessage` is the progress text shown while the hook runs; Qwen Code
  // accepts it on both command and http hooks.
  statusMessage: v.optional(safeString),
  // HTTP hooks: `headers` sets request headers (with `${VAR}` interpolation);
  // `allowedEnvVars` whitelists the env vars usable in URL/headers; `once`
  // limits execution to a single invocation per event per session.
  // https://github.com/QwenLM/qwen-code/blob/main/docs/users/features/hooks.md
  headers: v.optional(v.record(v.string(), safeString)),
  allowedEnvVars: v.optional(v.array(v.string())),
  once: v.optional(v.boolean()),
  // Claude Code `mcp_tool` hooks: `server` names a configured MCP server,
  // `tool` the tool to call on it, and `input` the (arbitrary JSON) arguments
  // passed to the tool, whose string values support `${path}` substitution.
  // https://code.claude.com/docs/en/hooks
  server: v.optional(safeString),
  tool: v.optional(safeString),
  input: v.optional(v.looseObject({})),
  // Claude Code `prompt` and `agent` hooks: the model used for evaluation
  // (defaults to a fast model when omitted). Also forwarded to Qwen Code
  // prompt hooks. On JetBrains Junie `model` hooks (`ModelResolve` only) it is
  // the model ID the hook selects for the workflow phase.
  model: v.optional(safeString),
  // JetBrains Junie `model` hooks: the reasoning effort wire ID selected
  // alongside `model` (e.g. `low`, `medium`, `high`, `xhigh`, `max`). Junie
  // documents the values only by example, so any string is accepted.
  // https://junie.jetbrains.com/docs/junie-cli-hooks.html
  effort: v.optional(safeString),
  // Qoder `agent` hooks: the tool allow-list of the verifier sub-agent (all
  // hook-safe tools when omitted) and its turn limit (50 upstream). A turn
  // count is a positive integer, so anything else is refused at parse time
  // rather than written into a config Qoder would reject.
  // https://docs.qoder.com/cli/hooks
  tools: v.optional(v.array(safeString)),
  maxTurns: v.optional(v.pipe(v.number(), v.safeInteger(), v.gtValue(0))),
  // AugmentCode command hooks: extra argv appended to `command` by the runner,
  // so a hook can pass arguments without quoting them into the command string.
  // Accepted by the shipped CLI's validator (`@augmentcode/auggie` 0.33.0),
  // though the docs page does not list it.
  args: v.optional(v.array(safeString)),
  // AugmentCode matcher-group options selecting what the runner puts in the
  // JSON payload the hook script receives (`includeConversationData`,
  // `includeMCPMetadata`, `includeUserContext`). Group-level upstream; stored
  // per definition here, like `sequential`, since the canonical model is a flat
  // list. https://docs.augmentcode.com/cli/hooks
  metadata: v.optional(v.looseObject({})),
  // Snowflake Cortex Code command hooks: a "remote hook" fetches the script
  // from a Git repository instead of the local tree — `source.source` is the
  // `github:<org>/<repo>/<path>` locator and `source.ref` the branch or commit.
  // `command` then names the interpreter (e.g. `bash`) the fetched file runs
  // under, so dropping this object would leave a bare interpreter with nothing
  // to execute. Only Cortex Code documents the field.
  // https://docs.snowflake.com/en/user-guide/cortex-code/extensibility#remote-hooks
  source: v.optional(
    v.looseObject({
      source: safeString,
      ref: v.optional(safeString),
    }),
  ),
  // Claude Code tool events (PreToolUse/PostToolUse/PostToolUseFailure/
  // PermissionRequest/PermissionDenied): `if` filters a hook by tool arguments,
  // holding a single permission rule with the same syntax as settings.json
  // permission rules (e.g. `"Bash(rm *)"`). Claude Code has no combining
  // (`&&`/`||`/list) syntax, so it round-trips as an opaque string.
  // https://code.claude.com/docs/en/hooks
  if: v.optional(safeString),
  // Codex CLI command hooks: a Windows-only override for `command`, so one hook
  // set can be cross-platform. Added in Codex CLI 0.131.0 (PR #22159); spelled
  // `command_windows` in the inline TOML `[hooks]` form and `commandWindows` in
  // `.codex/hooks.json`, which is the file rulesync writes.
  // https://learn.chatgpt.com/docs/hooks
  commandWindows: v.optional(safeString),
  // Codex CLI command hooks: the token threshold above which Codex writes the
  // hook's additional context to a file and passes the path instead of the
  // text itself. Defaults to 2500 upstream. Constrained to a non-negative
  // integer because a token count is one: a fractional or negative value would
  // be emitted verbatim and could make Codex reject the whole hooks file.
  // https://learn.chatgpt.com/docs/hooks
  additionalContextLimit: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(0))),
  // Codex CLI command and mcp_tool hooks: when true, Codex adds a
  // `workspace_roots` array to the hook input of `PreToolUse`, `PostToolUse`,
  // `Stop` and `SubagentStop` (rust-v0.178.0+). Defaults to false upstream.
  // https://github.com/openai/codex/pull/66725
  includeWorkspaceRoots: v.optional(v.boolean()),
  // Claude Code command hooks: `asyncRewake` runs the hook in the background
  // and wakes Claude on exit code 2 (it implies `async`). Hermes Agent reads it
  // as `async_rewake` (v1.0.8+), on some events only.
  // https://code.claude.com/docs/en/hooks
  asyncRewake: v.optional(v.boolean()),
  // Hermes Agent hooks paired with `asyncRewake`: how many times in a row the
  // hook may wake the session (upstream default 20, 0 for no limit).
  // https://github.com/NousResearch/hermes-agent/blob/v1.1.1/apps/docs/content/en/user-guide/features/hooks.md
  maxConsecutiveWakes: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(0))),
  // Qoder command hooks paired with `asyncRewake`: `rewakeMessage` overrides
  // the prefix of the system message injected when the hook exits with code 2,
  // and `rewakeSummary` overrides the one-line summary shown to the user and
  // the model (Qoder caps it at 300 characters).
  // https://docs.qoder.com/en/cli/hooks
  rewakeMessage: v.optional(safeString),
  rewakeSummary: v.optional(safeString),
  // Claude Code: feed a blocking hook's rejection reason back to the model and
  // continue the turn instead of ending it. Added for `PostToolUse` in 2.1.139.
  // https://code.claude.com/docs/en/hooks
  continueOnBlock: v.optional(v.boolean()),
  // JetBrains Junie: when true, a hook's non-empty stdout must be a JSON
  // object; anything else counts as a hook failure (which `blockOnError` /
  // `failClosed` then turns into a block on synchronous PreToolUse and Stop
  // hooks). Defaults to false upstream.
  // https://junie.jetbrains.com/docs/junie-cli-hooks.html
  strictJsonOutput: v.optional(v.boolean()),
  // JetBrains Junie matcher-entry fields: `id` is an optional identifier of
  // the entry, and `when` an object of conditions (`phase`, `scope`, `agent`,
  // `subagent`, `provider`, `sessionMode`, `hasPlan`, `interactive`) that must
  // all match, on top of `matcher`. Both belong to the matcher entry rather
  // than to a single hook, but are stored per definition so they survive the
  // canonical, flat list of definitions. `when` is kept opaque: Junie owns its
  // shape and validates it.
  // https://junie.jetbrains.com/docs/junie-cli-hooks.html
  id: v.optional(safeString),
  when: v.optional(v.looseObject({})),
  // Factory Droid PreToolUse hooks: when the hook rewrites an `Execute` command
  // through `updatedInput`, keep the model's `riskLevel` instead of
  // re-assessing it. Defaults to false upstream.
  // https://docs.factory.com/harness/hooks
  preserveRiskLevel: v.optional(v.boolean()),
});

export type HookDefinition = v.InferOutput<typeof HookDefinitionSchema>;

/**
 * All canonical hook event names.
 * Each tool supports a subset of these events.
 */
export const HOOK_EVENTS = [
  "sessionStart",
  "sessionEnd",
  "preToolUse",
  "postToolUse",
  "preModelInvocation",
  "postModelInvocation",
  "beforeSubmitPrompt",
  "stop",
  "subagentStop",
  "preCompact",
  "postCompact",
  "contextOffload",
  "postToolUseFailure",
  "subagentStart",
  "beforeShellExecution",
  "afterShellExecution",
  "beforeMCPExecution",
  "afterMCPExecution",
  "beforeReadFile",
  "afterFileEdit",
  "beforeAgentResponse",
  "afterAgentResponse",
  "afterAgentThought",
  "beforeTabFileRead",
  "afterTabFileEdit",
  "permissionRequest",
  "notification",
  "setup",
  "afterError",
  "beforeToolSelection",
  "worktreeCreate",
  "worktreeRemove",
  "workspaceOpen",
  "messageDisplay",
  "todoCreated",
  "todoCompleted",
  "stopFailure",
  "stopCancelled",
  "instructionsLoaded",
  "userPromptExpansion",
  "postToolBatch",
  "permissionDenied",
  "taskCreated",
  "taskCompleted",
  "teammateIdle",
  "configChange",
  "cwdChanged",
  "fileChanged",
  "directoryAdded",
  "elicitation",
  "elicitationResult",
  "sessionDelete",
  "preModelSwitch",
  "postModelSwitch",
  "preSkillShellCommand",
  "modelResolve",
  "sessionTitle",
  "queryEnd",
] as const;

/** All canonical hook event names. */
export type HookEvent = (typeof HOOK_EVENTS)[number];

/**
 * Hook events supported by OpenCode.
 *
 * `preCompact` maps to `experimental.session.compacting` and
 * `beforeSubmitPrompt` to `chat.message`, both of which the plugin docs
 * document as named `(input, output)` hooks rather than `event.type`
 * dispatches; the other entries are all generic events.
 *
 * @see https://opencode.ai/docs/plugins/
 */
export const OPENCODE_HOOK_EVENTS: readonly HookEvent[] = [
  "sessionStart",
  "preToolUse",
  "postToolUse",
  "stop",
  "afterFileEdit",
  "beforeShellExecution",
  "afterShellExecution",
  "permissionRequest",
  "preCompact",
  "postCompact",
  "afterError",
  "fileChanged",
  "notification",
  "permissionDenied",
  "beforeSubmitPrompt",
  "sessionDelete",
  "userPromptExpansion",
  "preModelInvocation",
];

/**
 * Hook events supported by Kilo. Kilo's plugin docs list the same event surface
 * as OpenCode's — including `session.compacted`, `session.error`,
 * `file.watcher.updated`, `permission.replied`, `session.deleted`,
 * `chat.message`, `chat.params`, `command.execute.before` and the
 * experimental compaction hook — with one exception: they document no TUI
 * events at all, so `tui.toast.show` (canonical `notification`) is left out
 * rather than emitted into a plugin where it may never fire.
 *
 * @see https://kilo.ai/docs/automate/extending/plugins
 */
export const KILO_HOOK_EVENTS: readonly HookEvent[] = OPENCODE_HOOK_EVENTS.filter(
  (event) => event !== "notification",
);

/**
 * OpenCode-style (OpenCode, Kilo, MiMo Code) events whose generated handler
 * can honor a `matcher`: the named hooks that expose a matchable subject —
 * `tool.execute.before/after` (`input.tool`) and `command.execute.before`
 * (`input.command`). See `NAMED_HOOK_MATCHER_SUBJECTS` in
 * `opencode-style-generator.ts`.
 */
export const OPENCODE_MATCHER_HOOK_EVENTS: readonly HookEvent[] = [
  "preToolUse",
  "postToolUse",
  "userPromptExpansion",
];

/**
 * OpenCode V2 events whose generated handler can honor a `matcher`: the tool
 * hooks, tested against the tool name (`event.tool`).
 */
export const OPENCODE_V2_MATCHER_HOOK_EVENTS: readonly HookEvent[] = [
  "preToolUse",
  "postToolUse",
  "postToolUseFailure",
];

/**
 * Amp Plugin API events with no canonical equivalent. They are accepted only
 * under the `amp.hooks` override block, keyed by their native Amp name, and are
 * emitted under that same name. `changes.prompt` fires while a client prepares
 * the prompt behind its Ship or Push to Branch button; its handler may return
 * `{ append }` to add instructions after that prompt.
 *
 * @see https://ampcode.com/docs/plugin-api
 */
export const AMP_OVERRIDE_ONLY_HOOK_EVENTS: readonly string[] = ["changes.prompt"];

/**
 * The {@link COPILOT_HOOK_EVENTS} whose hook entries honor an optional
 * `matcher` regex. The hooks reference documents matcher filtering on
 * `preToolUse` / `postToolUse` / `permissionRequest` (tool name), `preCompact`
 * (trigger) and `subagentStart` (agent name), plus `notification`; the last
 * two are not authorable for `copilot`, so they are not listed here. VS Code's
 * migration guide confirms the Copilot harness "applies documented matcher
 * rules" (only the legacy Local harness ignores them).
 *
 * @see https://docs.github.com/en/copilot/reference/hooks-reference
 * @see https://code.visualstudio.com/docs/agent-customization/migrate-customizations
 */
export const COPILOT_MATCHER_HOOK_EVENTS: readonly HookEvent[] = [
  "preToolUse",
  "postToolUse",
  "preCompact",
  "subagentStart",
];

/**
 * The {@link COPILOTCLI_HOOK_EVENTS} whose hook entries honor an optional
 * `matcher` regex: the shared {@link COPILOT_MATCHER_HOOK_EVENTS} plus the two
 * CLI-only events, `permissionRequest` (tool name) and `notification`
 * (notification type).
 *
 * Confirmed by the upstream changelog: v1.0.36 (2026-04-24, `preToolUse.matcher`
 * honored) and v1.0.63 (2026-06-15, "PostToolUse hook matchers (e.g.
 * `Edit|Write`) are now honored instead of silently dropped").
 * @see https://docs.github.com/en/copilot/reference/hooks-reference
 */
export const COPILOTCLI_MATCHER_HOOK_EVENTS: readonly HookEvent[] = [
  ...COPILOT_MATCHER_HOOK_EVENTS,
  "permissionRequest",
  "notification",
];

/**
 * Hook events supported by deepagents-cli (`deepagents-code` / `dcode`).
 *
 * These are the twelve Hooks v2 `HookEvent` members, GA since deepagents-code
 * 0.1.52. Canonical `contextOffload` is deliberately absent — see
 * {@link CANONICAL_TO_DEEPAGENTS_EVENT_NAMES}.
 * https://docs.langchain.com/oss/python/deepagents/cli/configuration
 */
export const DEEPAGENTS_HOOK_EVENTS: readonly HookEvent[] = [
  "sessionStart",
  "sessionEnd",
  "beforeSubmitPrompt",
  "permissionRequest",
  "preToolUse",
  "postToolUse",
  "postToolUseFailure",
  "stop",
  "preCompact",
  "notification",
  "subagentStart",
  "subagentStop",
];

/** The Codewhale events whose hooks can carry a tool-name matcher. */
export const CODEWHALE_MATCHER_HOOK_EVENTS: readonly HookEvent[] = [
  "preToolUse",
  "postToolUse",
  "afterError",
];

export const CANONICAL_TO_POOL_EVENT_NAMES: Record<string, string> = {
  preToolUse: "PreToolUse",
  postToolUse: "PostToolUse",
  beforeSubmitPrompt: "UserPromptSubmit",
  preCompact: "PreCompact",
  sessionStart: "SessionStart",
  stop: "Stop",
} satisfies Partial<Record<HookEvent, string>>;

/**
 * Hook events supported by Pool.
 *
 * Pool's `hooks` settings block fires six events, spelled the Claude Code
 * way: `PreToolUse`, `PostToolUse`, `UserPromptSubmit` (← `beforeSubmitPrompt`),
 * `PreCompact`, `SessionStart` and `Stop`. Every entry carries a `matcher`
 * (required by Pool's schema; `""`/`*` match any tool, a bare name is an exact
 * match, `a|b` lists names, anything else is a regular expression), which only
 * `PreToolUse`/`PostToolUse` test against the tool name.
 * @see https://docs.poolside.ai/hooks
 */
export const POOL_HOOK_EVENTS: readonly HookEvent[] = eventsOf(CANONICAL_TO_POOL_EVENT_NAMES);

export const POOL_TO_CANONICAL_EVENT_NAMES: Record<string, string> = invertRecord(
  CANONICAL_TO_POOL_EVENT_NAMES,
);

/**
 * Hook events supported by Qwen Code.
 *
 * Qwen Code documents a Claude-style PascalCase hooks surface under the `hooks`
 * key of `.qwen/settings.json`. Its event set differs from the Gemini-lineage
 * set (`BeforeAgent`/`AfterTool`/...), so qwencode defines its own constant.
 * The Qwen-specific events
 * `TodoCreated`, `TodoCompleted`, and `StopFailure` map to the canonical
 * `todoCreated`, `todoCompleted`, and `stopFailure` events respectively.
 * Qwen's `HookEventName` enum (`packages/core/src/hooks/types.ts`) also documents
 * `PostToolBatch`, `UserPromptExpansion`, `PermissionDenied`, and
 * `InstructionsLoaded`, which map to the canonical `postToolBatch`,
 * `userPromptExpansion`, `permissionDenied`, and `instructionsLoaded` events.
 * @see https://github.com/QwenLM/qwen-code/blob/main/docs/users/features/hooks.md
 */
export const QWENCODE_HOOK_EVENTS: readonly HookEvent[] = [
  "sessionStart",
  "sessionEnd",
  "preToolUse",
  "postToolUse",
  "postToolUseFailure",
  "postToolBatch",
  "beforeSubmitPrompt",
  "userPromptExpansion",
  "stop",
  "stopFailure",
  "subagentStart",
  "subagentStop",
  "preCompact",
  "postCompact",
  "permissionRequest",
  "permissionDenied",
  "notification",
  "instructionsLoaded",
  "todoCreated",
  "todoCompleted",
  // `hooks.MessageDisplay` landed in Qwen Code v0.19.10 (PR #6489): fires
  // repeatedly as the reply streams (payload message_id/displayed_text/is_final).
  "messageDisplay",
  // `hooks.SessionDelete` landed in Qwen Code v0.21.3 (PR #8059): fires after an
  // explicitly selected session is deleted (interactive `/delete` and the ACP
  // `deleteSession` request). It has no matcher support.
  "sessionDelete",
  // `hooks.FileChanged` landed in Qwen Code v0.27.0 (PR #13969): fires after an
  // explicitly watched file is added, modified or deleted. The matcher filters
  // on the file basename, so it is kept.
  "fileChanged",
];

export const CANONICAL_TO_KIMI_CODE_EVENT_NAMES: Record<string, string> = {
  sessionStart: "SessionStart",
  sessionEnd: "SessionEnd",
  beforeSubmitPrompt: "UserPromptSubmit",
  preToolUse: "PreToolUse",
  postToolUse: "PostToolUse",
  postToolUseFailure: "PostToolUseFailure",
  permissionRequest: "PermissionRequest",
  stop: "Stop",
  stopFailure: "StopFailure",
  notification: "Notification",
  subagentStart: "SubagentStart",
  subagentStop: "SubagentStop",
  preCompact: "PreCompact",
  postCompact: "PostCompact",
} satisfies Partial<Record<HookEvent, string>>;

/**
 * Hook events supported by Kimi Code.
 *
 * Kimi Code also exposes `PermissionResult`, `Interrupt`, and the four events
 * added in 0.32.0 (`TurnStarted`, `UserPromptQueued`, `TaskStarted`,
 * `SessionHeartbeat`), none of which is mapped onto a canonical rulesync event
 * here. `Interrupt` (fires instead of `Stop` when the user interrupts a turn)
 * does have a canonical shape — `stopCancelled`, which Grok Build, Codex CLI and
 * Cline map — but Kimi keeps it native-only for now, since an existing `kimi-code`
 * override addressing it by name would otherwise double up with a canonical
 * `stopCancelled` block; folding it in is a follow-up. All six are listed in
 * `KIMI_CODE_NATIVE_HOOK_EVENTS` so a per-tool `kimi-code` override can
 * address them by their native name.
 *
 * @see https://moonshotai.github.io/kimi-code/en/customization/hooks.html
 */
export const KIMI_CODE_HOOK_EVENTS: readonly HookEvent[] = eventsOf(
  CANONICAL_TO_KIMI_CODE_EVENT_NAMES,
);

/**
 * Every event name Kimi Code accepts in a `[[hooks]]` entry: the ones with a
 * canonical rulesync counterpart plus the native-only ones, which are reachable
 * through a per-tool `kimi-code` override that names them directly.
 *
 * `TurnStarted`, `UserPromptQueued`, `TaskStarted`, and `SessionHeartbeat` were
 * added in Kimi Code 0.32.0. They stay native-only: `TaskStarted` fires when a
 * background task starts and matches on task kind, whereas the canonical
 * `taskCreated` models Claude Code's blocking, matcher-less `TaskCreated`
 * (fired while a task is being created), so the two are not interchangeable.
 *
 * @see https://moonshotai.github.io/kimi-code/en/customization/hooks.html
 */
export const KIMI_CODE_NATIVE_HOOK_EVENTS = [
  ...Object.values(CANONICAL_TO_KIMI_CODE_EVENT_NAMES),
  "PermissionResult",
  "Interrupt",
  "TurnStarted",
  "UserPromptQueued",
  "TaskStarted",
  "SessionHeartbeat",
] as const;

export const KIMI_CODE_TO_CANONICAL_EVENT_NAMES: Record<string, string> = invertRecord(
  CANONICAL_TO_KIMI_CODE_EVENT_NAMES,
);

export const CANONICAL_TO_ZCODE_EVENT_NAMES: Record<string, string> = {
  sessionStart: "SessionStart",
  beforeSubmitPrompt: "UserPromptSubmit",
  preToolUse: "PreToolUse",
  postToolUse: "PostToolUse",
  postToolUseFailure: "PostToolUseFailure",
  permissionRequest: "PermissionRequest",
  stop: "Stop",
} satisfies Partial<Record<HookEvent, string>>;

/**
 * Hook events supported by ZCode.
 *
 * ZCode's configuration-file hooks expose exactly seven PascalCase events, all
 * of which have a clean canonical equivalent: `SessionStart`, `PreToolUse`,
 * `PostToolUse`, `PostToolUseFailure`, `PermissionRequest`, `Stop`, and
 * `UserPromptSubmit` ← `beforeSubmitPrompt`. An optional matcher is honored on
 * all of them except `UserPromptSubmit` and `Stop`, which expose no value to
 * match against. ZCode reads the matcher in one of two ways: a value made up
 * solely of letters, digits, underscores and `|` is an exact name list
 * (`Write|Edit` matches those two tool names, not the regex alternation), and
 * any other character makes the whole value a case-sensitive JavaScript regex.
 * Rulesync passes matchers through verbatim, so an authored value keeps
 * whichever reading ZCode gives it — worth knowing before escaping one.
 * Configuration hooks are read from the workspace config
 * `<project>/.zcode/config.json` (run only once the user trusts them) and the
 * user config `~/.zcode/cli/config.json`, and additionally require
 * `hooks.enabled: true` to run.
 *
 * ZCode also accepts a native `process` hook type (an argv run without a
 * shell) which has no canonical equivalent; see ZcodeHooks.
 *
 * @see https://zcode.z.ai/en/docs
 */
export const ZCODE_HOOK_EVENTS: readonly HookEvent[] = eventsOf(CANONICAL_TO_ZCODE_EVENT_NAMES);

export const ZCODE_TO_CANONICAL_EVENT_NAMES: Record<string, string> = invertRecord(
  CANONICAL_TO_ZCODE_EVENT_NAMES,
);

export const CANONICAL_TO_BOB_EVENT_NAMES: Record<string, string> = {
  sessionStart: "SessionStart",
  beforeSubmitPrompt: "UserPromptSubmit",
  preToolUse: "PreToolUse",
  postToolUse: "PostToolUse",
  preCompact: "PreCompact",
  postCompact: "PostCompact",
  stop: "Stop",
} satisfies Partial<Record<HookEvent, string>>;

/**
 * Hook events rulesync emits for IBM Bob from the shared `hooks` block.
 *
 * Bob reads `hooks` from `.bob/settings.json` (project) and
 * `~/.bob/settings/settings.json` (user) in the Claude-Code shape and fires
 * seven documented events: SessionStart, UserPromptSubmit, PreToolUse,
 * PostToolUse, PreCompact, PostCompact and Stop (Bob IDE and Bob Shell list
 * the same seven). Handlers are `command` or `http` hooks. Bob Shell 2.1.0
 * adds more events; see {@link BOB_OPT_IN_HOOK_EVENTS} for why they are not
 * emitted from the shared block.
 *
 * @see https://bob.ibm.com/docs/shell/configuration/lifecycle-hooks
 * @see https://bob.ibm.com/docs/ide/configuration/lifecycle-hooks
 */
export const BOB_HOOK_EVENTS: readonly HookEvent[] = eventsOf(CANONICAL_TO_BOB_EVENT_NAMES);

/**
 * The {@link BOB_HOOK_EVENTS} whose `matcher` regex Bob applies: the tool name
 * on PreToolUse / PostToolUse, `source` on SessionStart and `trigger` on
 * PreCompact / PostCompact. UserPromptSubmit and Stop have no matchable value.
 */
export const BOB_MATCHER_HOOK_EVENTS: readonly HookEvent[] = BOB_HOOK_EVENTS.filter(
  (event) => event !== "beforeSubmitPrompt" && event !== "stop",
);

/**
 * Canonical events that Bob Shell 2.1.0 (`@ibm/bob` on npm, 2026-11-09) can
 * fire under the native name given here, next to the override-only
 * `PermissionResolved`. They are not on the lifecycle-hooks pages yet.
 * `SessionEnd` is documented in the Bob Shell 2.1.0 changelog entry (its
 * `matcher` tests `reason`: `prompt_input_exit`, `clear`, `resume` or
 * `other`). Neither `PermissionRequest` nor `Notification` is documented for
 * Bob Shell: for the Shell, both are known only from the 2.1.0 npm bundle.
 * Bob IDE 2.3.0's changelog lists `PermissionRequest` and
 * `PermissionResolved`. Neither Bob IDE's docs nor its changelog
 * mention `SessionEnd`, so it is not known whether Bob IDE, which reads the
 * same settings file, accepts it. Revisit mapping `sessionEnd` from the shared
 * block once the lifecycle-hooks pages or the IDE changelog list it.
 *
 * They are deliberately not emitted from the shared `hooks` block: Bob Shell
 * before 2.1.0 validates the `hooks` object strictly against the seven
 * documented keys, and on any unknown key it ignores that settings file's
 * whole `hooks` block (PreToolUse guards included). Writing them must
 * therefore be an explicit opt-in under the `bob.hooks` override block, by
 * their native name, which is emitted verbatim and imported back there.
 *
 * @see https://bob.ibm.com/docs/shell/changelog
 * @see https://bob.ibm.com/docs/ide/changelog
 * @see https://registry.npmjs.org/@ibm/bob/-/bob-2.1.0.tgz
 */
export const BOB_OPT_IN_HOOK_EVENTS: Readonly<Partial<Record<HookEvent, string>>> = {
  sessionEnd: "SessionEnd",
  permissionRequest: "PermissionRequest",
  notification: "Notification",
};

/**
 * Every native event key Bob Shell 2.1.0's strict hooks schema accepts: the
 * seven documented events, the three opt-in ones and `PermissionResolved`,
 * which has no canonical counterpart. Any other key under `bob.hooks` is
 * dropped on generate, because one unknown key makes Bob ignore the file's
 * whole hooks block.
 */
export const BOB_NATIVE_HOOK_EVENTS: readonly string[] = [
  ...Object.values(CANONICAL_TO_BOB_EVENT_NAMES),
  ...Object.values(BOB_OPT_IN_HOOK_EVENTS),
  "PermissionResolved",
];

export const BOB_TO_CANONICAL_EVENT_NAMES: Record<string, string> = invertRecord(
  CANONICAL_TO_BOB_EVENT_NAMES,
);

export const CANONICAL_TO_TABNINE_EVENT_NAMES: Record<string, string> = {
  sessionStart: "SessionStart",
  sessionEnd: "SessionEnd",
  beforeSubmitPrompt: "BeforeAgent",
  stop: "AfterAgent",
  preModelInvocation: "BeforeModel",
  postModelInvocation: "AfterModel",
  beforeToolSelection: "BeforeToolSelection",
  preToolUse: "BeforeTool",
  postToolUse: "AfterTool",
  preCompact: "PreCompress",
  notification: "Notification",
} satisfies Partial<Record<HookEvent, string>>;

/**
 * Hook events supported by Tabnine CLI.
 *
 * Tabnine CLI reads `hooks` from `.tabnine/agent/settings.json` (project) and
 * `~/.tabnine/agent/settings.json` (user) and fires eleven events with
 * PascalCase names. Only `command` hooks exist; `matcher` is a regex over the
 * tool name for the two tool events and an exact string for the lifecycle
 * events, and `timeout` is expressed in milliseconds.
 *
 * @see https://docs.tabnine.com/main/getting-started/tabnine-cli/features/hooks
 * @see https://docs.tabnine.com/main/getting-started/tabnine-cli/features/hooks/configuration
 */
export const TABNINE_HOOK_EVENTS: readonly HookEvent[] = eventsOf(CANONICAL_TO_TABNINE_EVENT_NAMES);

export const TABNINE_TO_CANONICAL_EVENT_NAMES: Record<string, string> = invertRecord(
  CANONICAL_TO_TABNINE_EVENT_NAMES,
);

export const CANONICAL_TO_CORTEXCODE_EVENT_NAMES: Record<string, string> = {
  preToolUse: "PreToolUse",
  postToolUse: "PostToolUse",
  permissionRequest: "PermissionRequest",
  beforeSubmitPrompt: "UserPromptSubmit",
  sessionStart: "SessionStart",
  sessionEnd: "SessionEnd",
  preCompact: "PreCompact",
  stop: "Stop",
  subagentStop: "SubagentStop",
  notification: "Notification",
  setup: "Setup",
} satisfies Partial<Record<HookEvent, string>>;

/**
 * Hook events supported by Snowflake Cortex Code.
 *
 * Cortex Code reads `hooks` from `.cortex/settings.json` (project) and
 * `~/.snowflake/cortex/hooks.json` (user) in the Claude-Code-shaped layout:
 * PascalCase event names, a regex `matcher` over the tool name, and `command`
 * or `prompt` hooks with a `timeout` in seconds and an optional `enabled`
 * flag. `$CORTEX_PROJECT_DIR` resolves to the project root inside commands.
 *
 * @see https://docs.snowflake.com/en/user-guide/cortex-code/extensibility
 * @see https://docs.snowflake.com/en/user-guide/cortex-code/settings
 */
export const CORTEXCODE_HOOK_EVENTS: readonly HookEvent[] = eventsOf(
  CANONICAL_TO_CORTEXCODE_EVENT_NAMES,
);

export const CORTEXCODE_TO_CANONICAL_EVENT_NAMES: Record<string, string> = invertRecord(
  CANONICAL_TO_CORTEXCODE_EVENT_NAMES,
);

export const CANONICAL_TO_DEEPCODE_EVENT_NAMES: Record<string, string> = {
  preToolUse: "PreToolUse",
  permissionRequest: "PermissionRequest",
  postToolUse: "PostToolUse",
  preCompact: "PreCompact",
  postCompact: "PostCompact",
  sessionStart: "SessionStart",
  sessionEnd: "SessionEnd",
  beforeSubmitPrompt: "UserPromptSubmit",
  subagentStart: "SubagentStart",
  subagentStop: "SubagentStop",
  stop: "Stop",
} satisfies Partial<Record<HookEvent, string>>;

/**
 * Hook events supported by DeepCode (HKUDS).
 *
 * DeepCode reads `~/.deepcode/hooks.json` (user) in the Claude-Code-shaped
 * layout: `{ "hooks": { "<Event>": [{ "matcher"?, "hooks": [{ "type":
 * "command", "command", "timeout"?, "statusMessage"?, "async"? }] }] } }`,
 * with the eleven events of `HOOK_EVENT_NAMES`; unknown event keys are
 * ignored.
 *
 * @see https://github.com/HKUDS/DeepCode/blob/v2.4.0/core/harness/hooks/events.py
 * @see https://github.com/HKUDS/DeepCode/blob/v2.4.0/core/harness/hooks/discovery.py
 */
export const DEEPCODE_HOOK_EVENTS: readonly HookEvent[] = eventsOf(
  CANONICAL_TO_DEEPCODE_EVENT_NAMES,
);

export const DEEPCODE_TO_CANONICAL_EVENT_NAMES: Record<string, string> = invertRecord(
  CANONICAL_TO_DEEPCODE_EVENT_NAMES,
);

export const CANONICAL_TO_TRAE_EVENT_NAMES: Record<string, string> = {
  sessionStart: "SessionStart",
  beforeSubmitPrompt: "UserPromptSubmit",
  preToolUse: "PreToolUse",
  postToolUse: "PostToolUse",
  stop: "Stop",
  notification: "Notification",
} satisfies Partial<Record<HookEvent, string>>;

/**
 * Hook events supported by TRAE.
 *
 * TRAE reads `.trae/hooks.json` (project) and `~/.trae/hooks.json` (user):
 * `{ "version"?: 1, "hooks": { "<Event>": [{ "matcher"?, "hooks": [{ "type":
 * "command", "command", "timeout"? }] }] } }` with Claude-Code-style
 * PascalCase event names. `$TRAE_PROJECT_DIR` resolves to the workspace root
 * inside commands.
 *
 * @see https://docs.trae.ai/ide/hook-configuration-reference?_lang=en
 */
export const TRAE_HOOK_EVENTS: readonly HookEvent[] = eventsOf(CANONICAL_TO_TRAE_EVENT_NAMES);

export const TRAE_TO_CANONICAL_EVENT_NAMES: Record<string, string> = invertRecord(
  CANONICAL_TO_TRAE_EVENT_NAMES,
);

export const CANONICAL_TO_CODEBUDDY_EVENT_NAMES: Record<string, string> = {
  sessionStart: "SessionStart",
  beforeSubmitPrompt: "UserPromptSubmit",
  preToolUse: "PreToolUse",
  permissionRequest: "PermissionRequest",
  permissionDenied: "PermissionDenied",
  postToolUse: "PostToolUse",
  postToolUseFailure: "PostToolUseFailure",
  notification: "Notification",
  subagentStart: "SubagentStart",
  subagentStop: "SubagentStop",
  taskCreated: "TaskCreated",
  taskCompleted: "TaskCompleted",
  stop: "Stop",
  stopFailure: "StopFailure",
  teammateIdle: "TeammateIdle",
  instructionsLoaded: "InstructionsLoaded",
  configChange: "ConfigChange",
  cwdChanged: "CwdChanged",
  fileChanged: "FileChanged",
  worktreeCreate: "WorktreeCreate",
  worktreeRemove: "WorktreeRemove",
  preCompact: "PreCompact",
  postCompact: "PostCompact",
  elicitation: "Elicitation",
  elicitationResult: "ElicitationResult",
  sessionEnd: "SessionEnd",
  setup: "Setup",
  userPromptExpansion: "UserPromptExpansion",
} satisfies Partial<Record<HookEvent, string>>;

/**
 * Hook events supported by CodeBuddy Code.
 *
 * CodeBuddy Code reads hooks from the `hooks` key of `.codebuddy/settings.json`
 * (project) and `~/.codebuddy/settings.json` (user) in the Claude-Code shape:
 * PascalCase event names, a regex `matcher`, and `command`, `http`, `prompt`
 * or `agent` hooks with a `timeout` in seconds. The hooks reference documents ten events; the
 * plugins reference lists the full set, stating that plugin hooks "respond to
 * the same lifecycle events as user-defined hooks", so every event listed
 * there is supported here. The hooks reference also names `Setup`
 * (bootstrap/maintenance), and the published package's settings schema
 * (`@tencent-ai/codebuddy-code` 2.167.0) accepts `UserPromptExpansion`, whose
 * matcher filters on `command_name` as in Claude Code.
 *
 * @see https://www.codebuddy.ai/docs/cli/hooks
 * @see https://www.codebuddy.ai/docs/cli/plugins-reference
 * @see https://www.npmjs.com/package/@tencent-ai/codebuddy-code/v/2.167.0
 */
export const CODEBUDDY_HOOK_EVENTS: readonly HookEvent[] = eventsOf(
  CANONICAL_TO_CODEBUDDY_EVENT_NAMES,
);

/**
 * CodeBuddy Code events that fire on every occurrence and take no `matcher`.
 * The hooks reference's event matrix marks UserPromptSubmit, Stop,
 * SubagentStop and PostCompact as matcher-less; the plugin-only events that
 * fire on every occurrence follow Claude Code's documented set.
 * @see https://www.codebuddy.ai/docs/cli/hooks
 */
export const CODEBUDDY_NO_MATCHER_HOOK_EVENTS: readonly HookEvent[] = [
  "beforeSubmitPrompt",
  "stop",
  "subagentStop",
  "postCompact",
  "taskCreated",
  "taskCompleted",
  "teammateIdle",
  "cwdChanged",
  "worktreeCreate",
  "worktreeRemove",
];

/** CodeBuddy Code events whose hooks accept a `matcher`. */
export const CODEBUDDY_MATCHER_HOOK_EVENTS: readonly HookEvent[] = CODEBUDDY_HOOK_EVENTS.filter(
  (event) => !CODEBUDDY_NO_MATCHER_HOOK_EVENTS.includes(event),
);

export const CODEBUDDY_TO_CANONICAL_EVENT_NAMES: Record<string, string> = invertRecord(
  CANONICAL_TO_CODEBUDDY_EVENT_NAMES,
);

/**
 * Map canonical events to Freehand's hook events. Freehand has one tool, bash,
 * so `pre_bash` / `post_bash` stand for the tool events, and `post_turn` runs
 * when a turn ends.
 *
 * Hooks live under `hooks` in the user settings file `~/.freehand/config.json`
 * only: a repository cannot add one. Each entry is a command (a string, or
 * `{ "command", "timeout_s" }`) that gets a JSON event object on stdin; a
 * non-zero exit from a `pre_bash` hook blocks the command.
 *
 * @see https://github.com/microsoft/FreeHand/blob/v0.1.6/src/freehand/hooks.py
 * @see https://github.com/microsoft/FreeHand/blob/v0.1.6/docs/config.md
 */
export const CANONICAL_TO_FREEHAND_EVENT_NAMES: Record<string, string> = {
  sessionStart: "on_session_start",
  preToolUse: "pre_bash",
  postToolUse: "post_bash",
  // The shell-only events land on the same two bash events.
  beforeShellExecution: "pre_bash",
  afterShellExecution: "post_bash",
  stop: "post_turn",
} satisfies Partial<Record<HookEvent, string>>;

/** Canonical hook events the Freehand adapter emits. */
export const FREEHAND_HOOK_EVENTS: readonly HookEvent[] = eventsOf(
  CANONICAL_TO_FREEHAND_EVENT_NAMES,
);

/**
 * Freehand events whose canonical counterpart carries a tool `matcher`. A
 * matcher there is kept only when it selects the shell tool, the only one
 * Freehand has.
 */
export const FREEHAND_MATCHER_HOOK_EVENTS: readonly HookEvent[] = ["preToolUse", "postToolUse"];

/**
 * Map Freehand's hook events back to canonical camelCase. Spelled out rather
 * than inverted: two canonical events share each bash event, and import reads
 * them back as the tool events (with a `Bash` matcher, see the adapter).
 */
export const FREEHAND_TO_CANONICAL_EVENT_NAMES: Record<string, string> = {
  on_session_start: "sessionStart",
  pre_bash: "preToolUse",
  post_bash: "postToolUse",
  post_turn: "stop",
};

export const CANONICAL_TO_FX_EVENT_NAMES: Record<string, string> = {
  sessionStart: "SessionStart",
  sessionEnd: "SessionEnd",
  beforeSubmitPrompt: "UserPromptSubmit",
  instructionsLoaded: "InstructionsLoaded",
  preModelInvocation: "PreModelRequest",
  postModelInvocation: "PostModelRequest",
  preToolUse: "PreToolUse",
  permissionRequest: "PermissionRequest",
  permissionDenied: "PermissionDenied",
  postToolUse: "PostToolUse",
  postToolUseFailure: "PostToolUseFailure",
  postToolBatch: "PostToolBatch",
  stop: "Stop",
  stopFailure: "StopFailure",
  // fx's `Interrupt` runs after the user stops a turn, like Codex CLI's.
  stopCancelled: "Interrupt",
  subagentStart: "SubagentStart",
  subagentStop: "SubagentStop",
  preCompact: "PreCompact",
  postCompact: "PostCompact",
  notification: "Notification",
  configChange: "ConfigChange",
  preModelSwitch: "PreModelSwitch",
  postModelSwitch: "PostModelSwitch",
} satisfies Partial<Record<HookEvent, string>>;

/**
 * Hook events supported by fx.
 *
 * fx reads hooks from `.fx/hooks.json` (project, only in a trusted folder) and
 * `~/.fx/hooks.json` (user) in the Claude-Code shape: PascalCase event names,
 * a `matcher` per group, and `command` hooks with a `timeout` in seconds. These
 * cover all 23 of fx's user events (`user_events`); its internal `TurnEnd`
 * event is rejected in a hooks file, so it is not mapped.
 *
 * @see https://github.com/vercel-labs/fx/blob/v0.0.20/src/hooks/event.zig
 * @see https://github.com/vercel-labs/fx/blob/v0.0.20/src/hooks/config.zig
 */
export const FX_HOOK_EVENTS: readonly HookEvent[] = eventsOf(CANONICAL_TO_FX_EVENT_NAMES);

/**
 * fx events whose hooks filter on a value with `matcher`: the tool name for
 * the tool events, and the source, reason, load reason, trigger or
 * notification type for the others (`EventName.capabilities().match`). Every
 * other event runs its hooks on each occurrence.
 * @see https://github.com/vercel-labs/fx/blob/v0.0.20/src/hooks/event.zig
 */
export const FX_MATCHER_HOOK_EVENTS: readonly HookEvent[] = [
  "sessionStart",
  "sessionEnd",
  "instructionsLoaded",
  "preToolUse",
  "permissionRequest",
  "permissionDenied",
  "postToolUse",
  "postToolUseFailure",
  "preCompact",
  "postCompact",
  "notification",
  "configChange",
];

export const FX_TO_CANONICAL_EVENT_NAMES: Record<string, string> = invertRecord(
  CANONICAL_TO_FX_EVENT_NAMES,
);

/**
 * Map canonical camelCase event names to Codebuff (Freebuff) PascalCase.
 *
 * Freebuff Desktop reads the user hooks file `~/.agents/hooks.json` in Claude
 * Code's shape. It parses `PreToolUse`, `PostToolUse`, `SessionStart`,
 * `UserPromptSubmit` and `Stop`, but runs only `PreToolUse` and
 * `PostToolUse` (`RUNNABLE_HOOK_EVENTS`); the others are read and ignored, so
 * only the two runnable events are emitted.
 * @see https://github.com/CodebuffAI/freebuff/blob/9cd8afdd0c21c74e639250d0299247435e314eba/common/src/desktop-cloud/hooks.ts
 */
export const CANONICAL_TO_CODEBUFF_EVENT_NAMES: Record<string, string> = {
  preToolUse: "PreToolUse",
  postToolUse: "PostToolUse",
} satisfies Partial<Record<HookEvent, string>>;

/** Hook events Freebuff Desktop runs from `~/.agents/hooks.json`. */
export const CODEBUFF_HOOK_EVENTS: readonly HookEvent[] = eventsOf(
  CANONICAL_TO_CODEBUFF_EVENT_NAMES,
);

export const CODEBUFF_TO_CANONICAL_EVENT_NAMES: Record<string, string> = invertRecord(
  CANONICAL_TO_CODEBUFF_EVENT_NAMES,
);

export const CANONICAL_TO_QODER_EVENT_NAMES: Record<string, string> = {
  sessionStart: "SessionStart",
  sessionEnd: "SessionEnd",
  preToolUse: "PreToolUse",
  postToolUse: "PostToolUse",
  postToolUseFailure: "PostToolUseFailure",
  beforeSubmitPrompt: "UserPromptSubmit",
  stop: "Stop",
  stopFailure: "StopFailure",
  subagentStart: "SubagentStart",
  subagentStop: "SubagentStop",
  preCompact: "PreCompact",
  postCompact: "PostCompact",
  notification: "Notification",
  configChange: "ConfigChange",
  instructionsLoaded: "InstructionsLoaded",
  cwdChanged: "CwdChanged",
  fileChanged: "FileChanged",
  worktreeCreate: "WorktreeCreate",
  worktreeRemove: "WorktreeRemove",
  elicitation: "Elicitation",
  elicitationResult: "ElicitationResult",
  taskCreated: "TaskCreated",
  taskCompleted: "TaskCompleted",
  permissionRequest: "PermissionRequest",
  permissionDenied: "PermissionDenied",
  teammateIdle: "TeammateIdle",
  setup: "Setup",
  // Added in Qoder CLI 1.1.98. Both fire only on an explicit session model
  // change; the matcher is the destination model. A synchronous
  // `PreModelSwitch` hook can block the switch since CLI 1.2.5 (before, it was
  // notification-only); errors, timeouts and `async` hooks do not block it.
  preModelSwitch: "PreModelSwitch",
  postModelSwitch: "PostModelSwitch",
  // Fires once when a main-conversation request reaches its final outcome
  // (not for `/btw` side questions or subagent turns); the matcher is the
  // `reason` (`end_turn`, `abort`, `max_turns`, `error`,
  // `repeated_tool_call_denied`). Notification-only. All `QueryEnd` hooks
  // share one wait of 5 seconds by default, which `timeout` raises to at most
  // 15 seconds. Shipped in `@qoder-ai/qodercli` 1.1.110+.
  // https://docs.qoder.com/cli/hooks-reference
  queryEnd: "QueryEnd",
} satisfies Partial<Record<HookEvent, string>>;

/**
 * Hook events supported by Qoder (the Qoder CLI, IDE and JetBrains plugin).
 *
 * Qoder reads `hooks` from `~/.qoder/settings.json` (user),
 * `<project>/.qoder/settings.json` and `<project>/.qoder/settings.local.json`
 * in the Claude-Code-shaped layout: PascalCase event names, a `matcher` per
 * group, and `command` / `http` / `prompt` / `agent` handlers with a `timeout`
 * in seconds. These are the 29 documented events, plus `Setup`, which the
 * hooks reference no longer lists but the shipped CLI (1.2.x) still defines;
 * Claude Code's `MessageDisplay`, `UserPromptExpansion`, `PostToolBatch` and
 * `DirectoryAdded` have no Qoder counterpart.
 *
 * @see https://docs.qoder.com/en/cli/hooks-reference
 * @see https://docs.qoder.com/en/cli/hooks
 */
export const QODER_HOOK_EVENTS: readonly HookEvent[] = eventsOf(CANONICAL_TO_QODER_EVENT_NAMES);

export const QODER_TO_CANONICAL_EVENT_NAMES: Record<string, string> = invertRecord(
  CANONICAL_TO_QODER_EVENT_NAMES,
);

export const CANONICAL_TO_COMMANDCODE_EVENT_NAMES: Record<string, string> = {
  preToolUse: "PreToolUse",
  postToolUse: "PostToolUse",
  stop: "Stop",
  sessionStart: "SessionStart",
} satisfies Partial<Record<HookEvent, string>>;

/**
 * Hook events supported by Command Code.
 *
 * Command Code reads hooks from the `hooks` key of `.commandcode/settings.json`
 * (project) and `~/.commandcode/settings.json` (user) in the Claude-Code shape.
 * Four events are documented: PreToolUse, PostToolUse, Stop and SessionStart.
 * Only `command` hooks exist; `timeout` is in seconds (default 30, max 600)
 * and `$COMMANDCODE_PROJECT_DIR` resolves to the project root.
 *
 * @see https://commandcode.ai/docs/hooks
 */
export const COMMANDCODE_HOOK_EVENTS: readonly HookEvent[] = eventsOf(
  CANONICAL_TO_COMMANDCODE_EVENT_NAMES,
);

export const COMMANDCODE_TO_CANONICAL_EVENT_NAMES: Record<string, string> = invertRecord(
  CANONICAL_TO_COMMANDCODE_EVENT_NAMES,
);

/**
 * Map canonical events to Kimchi's hook events, in the Claude Code spelling
 * except `StopFail`.
 *
 * Kimchi's `TaskCompleted` is left out on purpose: it fires at the end of every
 * turn, not when a task is completed, so a canonical `taskCompleted` hook would
 * run far too often. It and Kimchi's own events (`TurnStart`, `MessageStart`,
 * `MessageEnd`, `ModelSelect`, `UserBash`) can be written under their native
 * names in the `kimchi.hooks` block.
 *
 * @see https://github.com/getkimchi/kimchi/blob/v1.70.1/src/extensions/hook-adapters/discovery.ts
 * @see https://github.com/getkimchi/kimchi/blob/v1.70.1/docs/hooks.md#claude-code-adapter
 */
export const CANONICAL_TO_KIMCHI_EVENT_NAMES: Record<string, string> = {
  sessionStart: "SessionStart",
  sessionEnd: "SessionEnd",
  preToolUse: "PreToolUse",
  postToolUse: "PostToolUse",
  postToolUseFailure: "PostToolUseFailure",
  postToolBatch: "PostToolBatch",
  beforeSubmitPrompt: "UserPromptSubmit",
  stop: "Stop",
  stopFailure: "StopFail",
  subagentStart: "SubagentStart",
  subagentStop: "SubagentStop",
  preCompact: "PreCompact",
  postCompact: "PostCompact",
  notification: "Notification",
} satisfies Partial<Record<HookEvent, string>>;

/** Canonical hook events the Kimchi adapter emits. */
export const KIMCHI_HOOK_EVENTS: readonly HookEvent[] = eventsOf(CANONICAL_TO_KIMCHI_EVENT_NAMES);

/**
 * Kimchi events that test a `matcher`: the tool name, the session source, or
 * the compaction trigger. Every other event runs all its hooks.
 */
export const KIMCHI_MATCHER_HOOK_EVENTS: readonly HookEvent[] = [
  "sessionStart",
  "preToolUse",
  "postToolUse",
  "postToolUseFailure",
  "preCompact",
  "postCompact",
];

export const KIMCHI_TO_CANONICAL_EVENT_NAMES: Record<string, string> = invertRecord(
  CANONICAL_TO_KIMCHI_EVENT_NAMES,
);

export const CANONICAL_TO_LETTACODE_EVENT_NAMES: Record<string, string> = {
  sessionStart: "SessionStart",
  sessionEnd: "SessionEnd",
  preToolUse: "PreToolUse",
  postToolUse: "PostToolUse",
  postToolUseFailure: "PostToolUseFailure",
  permissionRequest: "PermissionRequest",
  beforeSubmitPrompt: "UserPromptSubmit",
  notification: "Notification",
  stop: "Stop",
  subagentStop: "SubagentStop",
  preCompact: "PreCompact",
} satisfies Partial<Record<HookEvent, string>>;

/**
 * Hook events supported by Letta Code.
 *
 * Letta Code reads hooks from the `hooks` key of `.letta/settings.json`
 * (project), `.letta/settings.local.json` (personal project) and
 * `~/.letta/settings.json` (user) in the Claude-Code shape. The four tool
 * events take a regex `matcher`; the other events carry none. `timeout` is in
 * milliseconds (default 60000) and hooks run with the project directory as
 * their working directory.
 *
 * @see https://github.com/letta-ai/letta-code/blob/main/src/hooks/types.ts
 */
export const LETTACODE_HOOK_EVENTS: readonly HookEvent[] = eventsOf(
  CANONICAL_TO_LETTACODE_EVENT_NAMES,
);

export const LETTACODE_TO_CANONICAL_EVENT_NAMES: Record<string, string> = invertRecord(
  CANONICAL_TO_LETTACODE_EVENT_NAMES,
);

export const CANONICAL_TO_CONTINUE_EVENT_NAMES: Record<string, string> = {
  preToolUse: "PreToolUse",
  postToolUse: "PostToolUse",
  postToolUseFailure: "PostToolUseFailure",
  permissionRequest: "PermissionRequest",
  beforeSubmitPrompt: "UserPromptSubmit",
  sessionStart: "SessionStart",
  sessionEnd: "SessionEnd",
  stop: "Stop",
  notification: "Notification",
  subagentStart: "SubagentStart",
  subagentStop: "SubagentStop",
  preCompact: "PreCompact",
  configChange: "ConfigChange",
  teammateIdle: "TeammateIdle",
  taskCompleted: "TaskCompleted",
  worktreeCreate: "WorktreeCreate",
  worktreeRemove: "WorktreeRemove",
} satisfies Partial<Record<HookEvent, string>>;

/**
 * Hook events supported by the Continue CLI (`cn`).
 *
 * Continue reads a Claude-Code-compatible `hooks` key from
 * `~/.continue/settings.json` (user) and `.continue/settings.json` (project):
 * PascalCase event names, a regex `matcher` over the event's subject (tool
 * name, session source, ...), and `command` / `http` / `prompt` / `agent`
 * handlers with a `timeout` in seconds. `$CONTINUE_PROJECT_DIR` resolves to
 * the working directory inside commands. The event list is the CLI's
 * `HOOK_EVENT_NAMES`.
 *
 * @see https://github.com/continuedev/continue/blob/5522c6f44ca0ac3528b37244818fbfa39b5af470/extensions/cli/src/hooks/types.ts
 * @see https://github.com/continuedev/continue/blob/5522c6f44ca0ac3528b37244818fbfa39b5af470/extensions/cli/src/hooks/hookConfig.ts
 */
export const CONTINUE_HOOK_EVENTS: readonly HookEvent[] = eventsOf(
  CANONICAL_TO_CONTINUE_EVENT_NAMES,
);

export const CONTINUE_TO_CANONICAL_EVENT_NAMES: Record<string, string> = invertRecord(
  CANONICAL_TO_CONTINUE_EVENT_NAMES,
);

/**
 * Hermes Agent's native `VALID_HOOKS` set, in upstream source order.
 *
 * The authority is `hermes_cli/plugins.py`'s `VALID_HOOKS`, not the docs: at
 * v0.20.2 `website/docs/user-guide/features/plugins.md` (now
 * `apps/docs/content/en/user-guide/features/plugins.md`) says "26 lifecycle
 * events" and then lists 30, omitting the five `on_kanban_*` worker/task/dispatch
 * observers, `gateway_platform_event` and `transform_api_error_classification`.
 * Shell hooks are gated on the same set.
 *
 * Verified against the tag `v1.1.1`: `VALID_HOOKS` holds 54 entries, grown
 * from 23 at `v2026.8.3` (v0.20.0) and 37 at `v2026.8.16` (v0.20.2) — v0.21
 * added `agent_loop_stopped` and `on_room_member_activity`, v0.21.5 added
 * `pre_auxiliary_call` and `post_auxiliary_call`, v0.21.6 added
 * `post_gateway_admission`, `on_human_input_request` and
 * `on_human_input_resolved`, v0.22.3 added `on_session_delete` and
 * `post_compaction`, v0.23.1 added `on_session_open` and
 * `post_curator_run`, v0.23.4 added `on_session_prompt` and
 * `on_session_prompt_settled`, v1.0.0 added `on_tool_start`, v1.0.5 added
 * `pre_background_review`, and v1.1.0 added `on_steer_drained` and
 * `llm_http_response` (v0.23.5 through v1.1.1 added nothing else).
 * This list holds 51 of them — see
 * {@link HERMESAGENT_SHELL_UNSUPPORTED_HOOK_EVENTS} for the three exclusions.
 *
 * @see https://github.com/NousResearch/hermes-agent/blob/v1.1.1/hermes_cli/plugins.py
 */
export const HERMESAGENT_NATIVE_HOOK_EVENTS = [
  "pre_tool_call",
  "on_tool_start",
  "post_tool_call",
  "transform_terminal_output",
  "transform_tool_result",
  "transform_llm_output",
  "pre_llm_call",
  "post_llm_call",
  "on_stream_start",
  "on_stream_delta",
  "on_stream_end",
  "on_interim_message",
  "on_steer_drained",
  "pre_verify",
  "pre_api_request",
  "post_api_request",
  "api_request_error",
  "pre_auxiliary_call",
  "post_auxiliary_call",
  "on_session_start",
  "on_session_end",
  "on_session_finalize",
  "on_session_reset",
  "on_session_delete",
  "on_session_open",
  "on_session_prompt",
  "on_session_prompt_settled",
  "on_skill_lifecycle",
  "subagent_start",
  "subagent_stop",
  "pre_gateway_dispatch",
  "post_gateway_admission",
  "agent_loop_stopped",
  "pre_approval_request",
  "post_approval_response",
  "on_human_input_request",
  "on_human_input_resolved",
  "on_room_member_activity",
  "pre_transcription",
  "kanban_task_claimed",
  "kanban_task_completed",
  "kanban_task_blocked",
  "on_kanban_worker_spawned",
  "on_kanban_worker_exited",
  "on_kanban_worker_stale_claim",
  "on_kanban_task_updated",
  "on_kanban_dispatch_tick",
  "gateway_platform_event",
  "pre_command",
  "post_compaction",
  "post_curator_run",
] as const;

/**
 * `VALID_HOOKS` entries a SHELL hook may not register for. `VALID_HOOKS` doubles
 * as the shell-hook allow-list, but `SHELL_UNSUPPORTED_HOOKS` is subtracted from
 * it first: shell hooks cannot return these events' directives, so
 * `_parse_hooks_block` refuses the registration with a warning rather than
 * accepting it and dropping the return value.
 *
 * rulesync only ever writes shell hooks, so these are excluded from
 * {@link HERMESAGENT_NATIVE_HOOK_EVENTS} and warned about with their own message.
 * v1.0.5 added `pre_background_review` to both sets at once: the docs mark it
 * "Python plugins only", since only a plugin callback can return its
 * `{"action": "skip_skills"}` directive. v1.1.0 did the same with
 * `llm_http_response`, an observer for in-process Python plugins.
 *
 * @see https://github.com/NousResearch/hermes-agent/blob/v1.1.1/hermes_cli/plugins.py — `SHELL_UNSUPPORTED_HOOKS`
 * @see https://github.com/NousResearch/hermes-agent/blob/v1.1.1/agent/shell_hooks/spec.py — `_parse_hooks`
 */
export const HERMESAGENT_SHELL_UNSUPPORTED_HOOK_EVENTS = [
  "transform_api_error_classification",
  "pre_background_review",
  "llm_http_response",
] as const;

/**
 * Map canonical camelCase event names to Hermes Agent's native `VALID_HOOKS`
 * snake_case keys under the `hooks:` block of `~/.hermes/config.yaml`.
 */
export const CANONICAL_TO_HERMESAGENT_EVENT_NAMES: Record<string, string> = {
  sessionStart: "on_session_start",
  sessionEnd: "on_session_end",
  preToolUse: "pre_tool_call",
  postToolUse: "post_tool_call",
  preModelInvocation: "pre_llm_call",
  postModelInvocation: "post_llm_call",
  subagentStart: "subagent_start",
  subagentStop: "subagent_stop",
} satisfies Partial<Record<HookEvent, string>>;

/**
 * Hook events supported by Hermes Agent's native Shell Hooks system.
 *
 * Hermes validates hook events against a fixed `VALID_HOOKS` set — 54 entries as
 * of v1.1.1 (tag `v1.1.1`); see {@link HERMESAGENT_NATIVE_HOOK_EVENTS} for the
 * full list. Only the events with a clean 1:1 canonical equivalent are mapped
 * here. All other native events round-trip through `hermesagent.hooks`.
 * @see https://github.com/NousResearch/hermes-agent/blob/v1.1.1/apps/docs/content/en/user-guide/features/hooks.md
 */
export const HERMESAGENT_HOOK_EVENTS: readonly HookEvent[] = eventsOf(
  CANONICAL_TO_HERMESAGENT_EVENT_NAMES,
);

/**
 * Map Hermes Agent's native `VALID_HOOKS` keys back to canonical camelCase.
 */
export const HERMESAGENT_TO_CANONICAL_EVENT_NAMES: Record<string, string> = invertRecord(
  CANONICAL_TO_HERMESAGENT_EVENT_NAMES,
);

/**
 * Map canonical camelCase event names to jcode's `[hooks]` keys in
 * `~/.jcode/config.toml`. `pre_tool` is a gate (exit 2 or a `deny` JSON
 * decision blocks the call); the others are fire-and-forget observers.
 * @see https://github.com/1jehuang/jcode/blob/master/docs/HOOKS.md
 */
export const CANONICAL_TO_JCODE_EVENT_NAMES: Record<string, string> = {
  sessionStart: "session_start",
  sessionEnd: "session_end",
  preToolUse: "pre_tool",
  postToolUse: "post_tool",
  beforeSubmitPrompt: "turn_start",
  stop: "turn_end",
} satisfies Partial<Record<HookEvent, string>>;

/** Canonical hook events the jcode adapter emits. */
export const JCODE_HOOK_EVENTS: readonly HookEvent[] = eventsOf(CANONICAL_TO_JCODE_EVENT_NAMES);

/** Map jcode's `[hooks]` keys back to canonical camelCase. */
export const JCODE_TO_CANONICAL_EVENT_NAMES: Record<string, string> = invertRecord(
  CANONICAL_TO_JCODE_EVENT_NAMES,
);

/**
 * jcode hook keys with no canonical counterpart. They are authored, and
 * imported, under the `jcode.hooks` override block by their native name.
 * @see https://github.com/1jehuang/jcode/blob/master/docs/HOOKS.md
 */
export const JCODE_NATIVE_ONLY_HOOK_EVENTS = ["pre_tool_transform", "post_tool_feedback"] as const;

const hooksRecordSchema = v.record(v.string(), v.array(HookDefinitionSchema));

const HOOK_EVENT_SET: ReadonlySet<string> = new Set(HOOK_EVENTS);

/** Whether `value` is a canonical hook event name. */
export const isHookEvent = (value: string): value is HookEvent => HOOK_EVENT_SET.has(value);

/**
 * Top-level `hooks` record whose keys must be canonical event names, so typos
 * are rejected at parse time. Keys are validated with a refinement (instead of
 * an enum key schema) to keep the inferred type a plain string record.
 *
 * The per-tool override blocks below deliberately keep the lenient
 * `hooksRecordSchema`: some are documented to pass tool-native event keys
 * through verbatim (e.g. kiro-ide's IDE-only `PostFileSave`/`PreTaskExec`
 * triggers), which the canonical enum would reject.
 */
const canonicalHooksRecordSchema = v.pipe(
  v.record(v.string(), v.array(HookDefinitionSchema)),
  v.check(
    (record) => Object.keys(record).every((key) => HOOK_EVENT_SET.has(key)),
    (issue) => {
      const keys = Object.keys(issue.input);
      const unknown = keys.filter((key) => !HOOK_EVENT_SET.has(key));
      return `unknown hook event name(s): ${unknown.join(", ")}`;
    },
  ),
);

/**
 * Canonical hooks config (canonical event names in camelCase).
 */
export const HooksConfigSchema = v.looseObject({
  version: v.optional(v.number()),
  hooks: canonicalHooksRecordSchema,
  cursor: v.optional(v.looseObject({ hooks: v.optional(hooksRecordSchema) })),
  claudecode: v.optional(v.looseObject({ hooks: v.optional(hooksRecordSchema) })),
  copilot: v.optional(v.looseObject({ hooks: v.optional(hooksRecordSchema) })),
  copilotcli: v.optional(
    v.looseObject({
      hooks: v.optional(hooksRecordSchema),
      // Copilot CLI settings switch that disables every hook when true. It
      // lives in `settings.json`, not in the hooks file.
      disableAllHooks: v.optional(v.boolean()),
    }),
  ),
  opencode: v.optional(v.looseObject({ hooks: v.optional(hooksRecordSchema) })),
  opencodev1: v.optional(v.looseObject({ hooks: v.optional(hooksRecordSchema) })),
  kilo: v.optional(v.looseObject({ hooks: v.optional(hooksRecordSchema) })),
  mimocode: v.optional(v.looseObject({ hooks: v.optional(hooksRecordSchema) })),
  pi: v.optional(v.looseObject({ hooks: v.optional(hooksRecordSchema) })),
  omp: v.optional(v.looseObject({ hooks: v.optional(hooksRecordSchema) })),
  gajaecode: v.optional(v.looseObject({ hooks: v.optional(hooksRecordSchema) })),
  amp: v.optional(v.looseObject({ hooks: v.optional(hooksRecordSchema) })),
  factorydroid: v.optional(
    v.looseObject({
      hooks: v.optional(hooksRecordSchema),
      // Droid's switches at the top level of `hooks.json`: whether its hooks
      // are turned off, and whether the transcript shows hook rows.
      hooksDisabled: v.optional(v.boolean()),
      showHookOutput: v.optional(v.boolean()),
    }),
  ),
  freehand: v.optional(v.looseObject({ hooks: v.optional(hooksRecordSchema) })),
  fx: v.optional(v.looseObject({ hooks: v.optional(hooksRecordSchema) })),
  codexcli: v.optional(v.looseObject({ hooks: v.optional(hooksRecordSchema) })),
  openbitfun: v.optional(v.looseObject({ hooks: v.optional(hooksRecordSchema) })),
  openhands: v.optional(v.looseObject({ hooks: v.optional(hooksRecordSchema) })),
  goose: v.optional(v.looseObject({ hooks: v.optional(hooksRecordSchema) })),
  deepagents: v.optional(v.looseObject({ hooks: v.optional(hooksRecordSchema) })),
  deepcode: v.optional(v.looseObject({ hooks: v.optional(hooksRecordSchema) })),
  kiro: v.optional(v.looseObject({ hooks: v.optional(hooksRecordSchema) })),
  "kiro-cli": v.optional(v.looseObject({ hooks: v.optional(hooksRecordSchema) })),
  "kiro-ide": v.optional(v.looseObject({ hooks: v.optional(hooksRecordSchema) })),
  devin: v.optional(v.looseObject({ hooks: v.optional(hooksRecordSchema) })),
  dsh: v.optional(v.looseObject({ hooks: v.optional(hooksRecordSchema) })),
  augmentcode: v.optional(v.looseObject({ hooks: v.optional(hooksRecordSchema) })),
  "antigravity-ide": v.optional(v.looseObject({ hooks: v.optional(hooksRecordSchema) })),
  "antigravity-cli": v.optional(v.looseObject({ hooks: v.optional(hooksRecordSchema) })),
  hermesagent: v.optional(v.looseObject({ hooks: v.optional(hooksRecordSchema) })),
  jcode: v.optional(v.looseObject({ hooks: v.optional(hooksRecordSchema) })),
  junie: v.optional(v.looseObject({ hooks: v.optional(hooksRecordSchema) })),
  gitlabduo: v.optional(v.looseObject({ hooks: v.optional(hooksRecordSchema) })),
  vibe: v.optional(v.looseObject({ hooks: v.optional(hooksRecordSchema) })),
  codewhale: v.optional(v.looseObject({ hooks: v.optional(hooksRecordSchema) })),
  reasonix: v.optional(v.looseObject({ hooks: v.optional(hooksRecordSchema) })),
  grokbuild: v.optional(v.looseObject({ hooks: v.optional(hooksRecordSchema) })),
  kimchi: v.optional(v.looseObject({ hooks: v.optional(hooksRecordSchema) })),
  "kimi-code": v.optional(
    v.looseObject({
      hooks: v.optional(hooksRecordSchema),
      // When false, commands are emitted verbatim instead of being wrapped to
      // `cd` into the directory holding the source `.rulesync/hooks.jsonc`.
      runFromSourceDirectory: v.optional(v.boolean()),
    }),
  ),
  zcode: v.optional(v.looseObject({ hooks: v.optional(hooksRecordSchema) })),
  zero: v.optional(v.looseObject({ hooks: v.optional(hooksRecordSchema) })),
  crush: v.optional(v.looseObject({ hooks: v.optional(hooksRecordSchema) })),
  pool: v.optional(v.looseObject({ hooks: v.optional(hooksRecordSchema) })),
  bob: v.optional(v.looseObject({ hooks: v.optional(hooksRecordSchema) })),
  codebuddy: v.optional(v.looseObject({ hooks: v.optional(hooksRecordSchema) })),
  cortexcode: v.optional(v.looseObject({ hooks: v.optional(hooksRecordSchema) })),
  trae: v.optional(v.looseObject({ hooks: v.optional(hooksRecordSchema) })),
  commandcode: v.optional(v.looseObject({ hooks: v.optional(hooksRecordSchema) })),
  lettacode: v.optional(v.looseObject({ hooks: v.optional(hooksRecordSchema) })),
  continue: v.optional(v.looseObject({ hooks: v.optional(hooksRecordSchema) })),
  tabnine: v.optional(v.looseObject({ hooks: v.optional(hooksRecordSchema) })),
  qwencode: v.optional(
    v.looseObject({
      hooks: v.optional(hooksRecordSchema),
      // Qwen Code top-level switch that disables every hook when true.
      disableAllHooks: v.optional(v.boolean()),
      // Qwen Code's persistent per-hook disable list (`hooks.disabled` in
      // settings.json, v0.30.0+): hook names or stable hook keys
      // (`v1:<Event>:<matcher-or-*>:<hash>`). When absent, generate keeps the
      // list already in the file.
      // https://github.com/QwenLM/qwen-code/blob/v0.30.6/docs/users/features/hooks.md#disabling-individual-hooks
      hooksDisabled: v.optional(v.array(safeString)),
    }),
  ),
});

export type HooksConfig = v.InferOutput<typeof HooksConfigSchema>;

/**
 * Map canonical camelCase event names to Claude PascalCase.
 */
export const CANONICAL_TO_CLAUDE_EVENT_NAMES: Record<string, string> = {
  sessionStart: "SessionStart",
  sessionEnd: "SessionEnd",
  preToolUse: "PreToolUse",
  postToolUse: "PostToolUse",
  beforeSubmitPrompt: "UserPromptSubmit",
  stop: "Stop",
  subagentStop: "SubagentStop",
  preCompact: "PreCompact",
  permissionRequest: "PermissionRequest",
  notification: "Notification",
  setup: "Setup",
  worktreeCreate: "WorktreeCreate",
  worktreeRemove: "WorktreeRemove",
  messageDisplay: "MessageDisplay",
  // Added to follow the current documented event surface.
  instructionsLoaded: "InstructionsLoaded",
  userPromptExpansion: "UserPromptExpansion",
  postToolUseFailure: "PostToolUseFailure",
  postToolBatch: "PostToolBatch",
  permissionDenied: "PermissionDenied",
  subagentStart: "SubagentStart",
  taskCreated: "TaskCreated",
  taskCompleted: "TaskCompleted",
  stopFailure: "StopFailure",
  teammateIdle: "TeammateIdle",
  configChange: "ConfigChange",
  cwdChanged: "CwdChanged",
  fileChanged: "FileChanged",
  // Fires after `/add-dir` or the SDK `register_repo_root` control request
  // registers a new working directory mid-session. The matcher filters on how
  // the directory was added (`slash_command`, `register_repo_root`).
  // https://code.claude.com/docs/en/hooks
  directoryAdded: "DirectoryAdded",
  postCompact: "PostCompact",
  elicitation: "Elicitation",
  elicitationResult: "ElicitationResult",
  // Added in 2.1.251. `PreModelSwitch` runs before a requested model switch and
  // can block it; `PostModelSwitch` runs after the session's model changes. Both
  // match on the canonical name of the model being switched to.
  // https://code.claude.com/docs/en/hooks
  preModelSwitch: "PreModelSwitch",
  postModelSwitch: "PostModelSwitch",
  // Added in 2.1.332. Runs before a shell command injected by a loading skill
  // (`!`<command>``) and can block it; `PreToolUse` does not fire for those.
  // The matcher selects the tool that runs the command (`Bash`, `PowerShell`).
  // Older Claude Code versions show an "Unknown hook event" dialog for it.
  // https://code.claude.com/docs/en/hooks#preskillshellcommand
  preSkillShellCommand: "PreSkillShellCommand",
  // Added in 2.1.335. Runs when an interrupt (such as `Esc`) ends the main
  // conversation's turn; the matcher tests the interrupt `source` (`user`,
  // `session`, `system`). It cannot block, so output and exit code are ignored
  // except `terminalSequence`. Same shape as Codex CLI's `Interrupt`.
  // Shared `stopCancelled` hooks therefore also reach Claude Code now; they
  // need v2.1.335 or later (older versions show an "Unknown hook event"
  // dialog), and users who do not want that can move the hook into a
  // tool-specific `<tool>.hooks` override or leave `claudecode` out of their
  // targets.
  // https://code.claude.com/docs/en/hooks#interrupt
  stopCancelled: "Interrupt",
} satisfies Partial<Record<HookEvent, string>>;

/**
 * Hook events supported by Claude Code.
 *
 * Covers the full documented event surface.
 * @see https://code.claude.com/docs/en/hooks#hook-events
 */
export const CLAUDE_HOOK_EVENTS: readonly HookEvent[] = eventsOf(CANONICAL_TO_CLAUDE_EVENT_NAMES);

/**
 * Map Claude PascalCase event names to canonical camelCase.
 */
export const CLAUDE_TO_CANONICAL_EVENT_NAMES: Record<string, string> = invertRecord(
  CANONICAL_TO_CLAUDE_EVENT_NAMES,
);

/**
 * Map canonical camelCase event names to Devin Local PascalCase.
 *
 * Devin Local reuses the same Claude-style PascalCase event names for the
 * subset of events it supports.
 * @see https://docs.devin.ai/cli/extensibility/hooks/overview
 */
export const CANONICAL_TO_DEVIN_EVENT_NAMES: Record<string, string> = {
  sessionStart: "SessionStart",
  sessionEnd: "SessionEnd",
  preToolUse: "PreToolUse",
  postToolUse: "PostToolUse",
  beforeSubmitPrompt: "UserPromptSubmit",
  stop: "Stop",
  permissionRequest: "PermissionRequest",
  // `PreCompact` (CLI v3000.11.92) runs before context compaction and takes a
  // `manual` / `auto` trigger matcher.
  preCompact: "PreCompact",
  // Devin's post-context-compaction event is emitted under the long-standing
  // `PostCompaction` key, which v3000.11.92 keeps supported next to the new
  // `PostCompact` and which older CLIs also read.
  // https://docs.devin.ai/cli/changelog/stable
  postCompact: "PostCompaction",
  // `SessionTitle` (CLI v3000.17.16) fires once in a new local session when the
  // generated title is ready; a hook can replace it with
  // `hookSpecificOutput.sessionTitle`. Not fired in cloud sessions.
  // https://docs.devin.ai/cli/extensibility/hooks/lifecycle-hooks
  sessionTitle: "SessionTitle",
} satisfies Partial<Record<HookEvent, string>>;

/**
 * Hook events supported by Devin Local (native `.devin/` hooks).
 *
 * Devin Local adopts a Claude-Code-style lifecycle hooks surface. It documents
 * nine events: `PreToolUse`, `PostToolUse`, `PermissionRequest`,
 * `UserPromptSubmit`, `Stop`, `SessionStart`, `SessionTitle` (CLI
 * v3000.17.16; fires when a new session's generated title is ready and can
 * replace it), `SessionEnd`, and `PostCompaction` (fires after context
 * compaction; added in the Devin CLI stable changelog —
 * https://docs.devin.ai/cli/changelog/stable). CLI
 * v3000.11.92 added `PreCompact` and `PostCompact`, which run before and after
 * compaction with `manual` / `auto` trigger matchers; `PostCompaction` stays
 * supported. The tool/permission events (`PreToolUse`/`PostToolUse`/
 * `PermissionRequest`) carry a `matcher` (regex against `tool_name`) and
 * `PreCompact` a trigger matcher; the other session/turn/compaction events do
 * not.
 *
 * Hooks live in `.devin/hooks.v1.json` (project, standalone — the hooks object
 * is the entire file) or under the `"hooks"` key of `.devin/config.json` /
 * `~/.config/devin/config.json`.
 *
 * @see https://docs.devin.ai/cli/extensibility/hooks/overview
 */
export const DEVIN_HOOK_EVENTS: readonly HookEvent[] = eventsOf(CANONICAL_TO_DEVIN_EVENT_NAMES);

/**
 * Map Devin Local PascalCase event names to canonical camelCase. `PostCompact`
 * (CLI v3000.11.92) is accepted on import as an alias of `PostCompaction`.
 */
export const DEVIN_TO_CANONICAL_EVENT_NAMES: Record<string, string> = {
  ...invertRecord(CANONICAL_TO_DEVIN_EVENT_NAMES),
  PostCompact: "postCompact",
};

/**
 * Map canonical camelCase event names to AugmentCode PascalCase.
 * Auggie reuses the same PascalCase names as Claude for the events it supports.
 */
export const CANONICAL_TO_AUGMENTCODE_EVENT_NAMES: Record<string, string> = {
  preToolUse: "PreToolUse",
  postToolUse: "PostToolUse",
  sessionStart: "SessionStart",
  sessionEnd: "SessionEnd",
  stop: "Stop",
  notification: "Notification",
  // `PromptSubmit`, added in auggie 0.27.0 (2026-05-14).
  // https://www.augmentcode.com/changelog/auggie-cli-0-27-0-release-notes
  beforeSubmitPrompt: "PromptSubmit",
} satisfies Partial<Record<HookEvent, string>>;

/**
 * Hook events supported by AugmentCode (Auggie CLI).
 * Auggie mirrors Claude Code's lifecycle hooks but exposes a smaller set:
 * PreToolUse / PostToolUse (tool events, matcher-aware) plus the
 * SessionStart / SessionEnd / Stop / Notification session events (no matcher).
 * @see https://docs.augmentcode.com/cli/hooks
 */
export const AUGMENTCODE_HOOK_EVENTS: readonly HookEvent[] = eventsOf(
  CANONICAL_TO_AUGMENTCODE_EVENT_NAMES,
);

/**
 * Map AugmentCode PascalCase event names to canonical camelCase.
 */
export const AUGMENTCODE_TO_CANONICAL_EVENT_NAMES: Record<string, string> = invertRecord(
  CANONICAL_TO_AUGMENTCODE_EVENT_NAMES,
);

/**
 * Map canonical camelCase event names to Antigravity PascalCase.
 * Antigravity uses the same PascalCase names as Claude for its session/tool/turn events,
 * plus `PreInvocation`/`PostInvocation` for the model-invocation lifecycle.
 */
export const CANONICAL_TO_ANTIGRAVITY_EVENT_NAMES: Record<string, string> = {
  sessionStart: "SessionStart",
  preToolUse: "PreToolUse",
  postToolUse: "PostToolUse",
  preModelInvocation: "PreInvocation",
  postModelInvocation: "PostInvocation",
  stop: "Stop",
} satisfies Partial<Record<HookEvent, string>>;

/**
 * Hook events supported by Google Antigravity (both the IDE and the CLI).
 *
 * Antigravity exposes a Claude-style hooks surface covering the six
 * session/tool/model/turn lifecycle events it documents: `SessionStart`,
 * `PreToolUse`, `PostToolUse`, `PreInvocation`, `PostInvocation`, and `Stop`.
 * `SessionStart`, the model-invocation events (`PreInvocation`/`PostInvocation`)
 * and `Stop` are matcher-less handler lists.
 * https://antigravity.google/docs/hooks
 */
export const ANTIGRAVITY_HOOK_EVENTS: readonly HookEvent[] = eventsOf(
  CANONICAL_TO_ANTIGRAVITY_EVENT_NAMES,
);

/**
 * Map Antigravity PascalCase event names to canonical camelCase.
 */
export const ANTIGRAVITY_TO_CANONICAL_EVENT_NAMES: Record<string, string> = invertRecord(
  CANONICAL_TO_ANTIGRAVITY_EVENT_NAMES,
);

/**
 * Map canonical camelCase event names to Cursor camelCase.
 * Currently 1:1 but kept explicit so divergences are easy to add.
 */
export const CANONICAL_TO_CURSOR_EVENT_NAMES: Record<string, string> = {
  sessionStart: "sessionStart",
  sessionEnd: "sessionEnd",
  preToolUse: "preToolUse",
  postToolUse: "postToolUse",
  beforeSubmitPrompt: "beforeSubmitPrompt",
  stop: "stop",
  subagentStop: "subagentStop",
  preCompact: "preCompact",
  postToolUseFailure: "postToolUseFailure",
  subagentStart: "subagentStart",
  beforeShellExecution: "beforeShellExecution",
  afterShellExecution: "afterShellExecution",
  beforeMCPExecution: "beforeMCPExecution",
  afterMCPExecution: "afterMCPExecution",
  beforeReadFile: "beforeReadFile",
  afterFileEdit: "afterFileEdit",
  afterAgentResponse: "afterAgentResponse",
  afterAgentThought: "afterAgentThought",
  beforeTabFileRead: "beforeTabFileRead",
  afterTabFileEdit: "afterTabFileEdit",
  workspaceOpen: "workspaceOpen",
} satisfies Partial<Record<HookEvent, string>>;

/** Hook events supported by Cursor. */
export const CURSOR_HOOK_EVENTS: readonly HookEvent[] = eventsOf(CANONICAL_TO_CURSOR_EVENT_NAMES);

/**
 * Map Cursor camelCase event names to canonical camelCase.
 */
export const CURSOR_TO_CANONICAL_EVENT_NAMES: Record<string, string> = invertRecord(
  CANONICAL_TO_CURSOR_EVENT_NAMES,
);

/**
 * Map canonical camelCase event names to Factory Droid PascalCase.
 */
export const CANONICAL_TO_FACTORYDROID_EVENT_NAMES: Record<string, string> = {
  sessionStart: "SessionStart",
  sessionEnd: "SessionEnd",
  preToolUse: "PreToolUse",
  postToolUse: "PostToolUse",
  beforeSubmitPrompt: "UserPromptSubmit",
  stop: "Stop",
  subagentStop: "SubagentStop",
  preCompact: "PreCompact",
  notification: "Notification",
} satisfies Partial<Record<HookEvent, string>>;

/**
 * Hook events supported by Factory Droid.
 *
 * Matches the documented 9-event set (PreToolUse, PostToolUse, UserPromptSubmit,
 * Notification, Stop, SubagentStop, PreCompact, SessionStart, SessionEnd).
 * `Setup` and `PermissionRequest` are NOT valid Droid events and were removed
 * to avoid emitting dead keys. https://docs.factory.com/harness/hooks
 */
export const FACTORYDROID_HOOK_EVENTS: readonly HookEvent[] = eventsOf(
  CANONICAL_TO_FACTORYDROID_EVENT_NAMES,
);

/**
 * Map Factory Droid PascalCase event names to canonical camelCase.
 */
export const FACTORYDROID_TO_CANONICAL_EVENT_NAMES: Record<string, string> = invertRecord(
  CANONICAL_TO_FACTORYDROID_EVENT_NAMES,
);

/**
 * Map canonical camelCase event names to OpenCode dot-notation.
 */
export const CANONICAL_TO_OPENCODE_EVENT_NAMES: Record<string, string> = {
  sessionStart: "session.created",
  preToolUse: "tool.execute.before",
  postToolUse: "tool.execute.after",
  stop: "session.idle",
  afterFileEdit: "file.edited",
  // The shell events are NOT in this map: OpenCode has no shell-execution
  // lifecycle event (`command.executed` is a slash-command event), so they are
  // emitted as `tool.execute.before/after` named hooks gated on the `bash`
  // tool — see `SHELL_EVENT_TOOL_GATES` in `opencode-style-generator.ts`.
  permissionRequest: "permission.asked",
  // `permission.replied` fires for every reply, so the generated handler gates
  // on a rejecting reply — see `GENERIC_EVENT_PROPERTY_GATES` in
  // `opencode-style-generator.ts`.
  permissionDenied: "permission.replied",
  notification: "tui.toast.show",
  // Named `(input, output)` hooks, not `event.type` dispatches — see
  // `NAMED_HOOK_MATCHER_SUBJECTS` in `opencode-style-generator.ts`.
  preCompact: "experimental.session.compacting",
  beforeSubmitPrompt: "chat.message",
  // Fires only for slash commands, on the expanded parts right before they
  // are submitted (`chat.message` covers every prompt).
  userPromptExpansion: "command.execute.before",
  // Fires before every LLM request, for the main agent and subagents alike.
  preModelInvocation: "chat.params",
  postCompact: "session.compacted",
  afterError: "session.error",
  fileChanged: "file.watcher.updated",
  sessionDelete: "session.deleted",
};

/**
 * Map canonical camelCase event names to Kilo dot-notation.
 *
 * Shared with OpenCode: the two name the same events. The `notification` entry
 * is unreachable for Kilo because `KILO_HOOK_EVENTS` omits it, and the
 * generator emits only supported events.
 */
export const CANONICAL_TO_KILO_EVENT_NAMES: Record<string, string> =
  CANONICAL_TO_OPENCODE_EVENT_NAMES;

/**
 * Map canonical camelCase event names to OpenCode V2 plugin hook points, as
 * `<domain>:<name>`:
 * - `tool:` / `session:` — a `ctx.<domain>.hook(name, ...)` registration;
 * - `event:` — a public event type delivered by `ctx.event.subscribe()`.
 *
 * The shell events reuse the tool hooks gated on the `shell` tool (V1 named it
 * `bash`), and `postToolUse` / `postToolUseFailure` split `execute.after` by
 * its `status`; see `opencode-v2-plugin-generator.ts`. `stop` maps to the
 * `experimental.idle` session hook (OpenCode 2.2.1+), which runs when a
 * Session finishes model work with no pending input, just before it goes idle,
 * and lets a plugin admit input that continues the same execution. That makes
 * it an actionable stop boundary like Pi's `agent_before_settle`: a stop
 * command exiting with code 2 continues the agent once. Before 2.2.1 the hook
 * never runs, so the generated plugin falls back to the observe-only
 * `session.execution.succeeded` event earlier versions mapped `stop` to, until
 * the idle hook has run once (see `opencode-v2-plugin-generator.ts`).
 *
 * @see https://opencode.ai/v2/docs/build/plugins/
 * @see https://github.com/anomalyco/opencode/blob/v2.4.2/packages/plugin/src/README.md
 */
export const CANONICAL_TO_OPENCODE_V2_EVENT_NAMES: Record<string, string> = {
  sessionStart: "event:session.created",
  sessionDelete: "event:session.deleted",
  preToolUse: "tool:execute.before",
  postToolUse: "tool:execute.after",
  postToolUseFailure: "tool:execute.after",
  beforeShellExecution: "tool:execute.before",
  afterShellExecution: "tool:execute.after",
  beforeSubmitPrompt: "session:prompt",
  // Fires before every agent-loop model call (not compaction or title calls).
  preModelInvocation: "session:context",
  preCompact: "session:compaction",
  postCompact: "event:session.compaction.ended",
  stop: "session:experimental.idle",
  afterError: "event:session.execution.failed",
  permissionRequest: "event:permission.asked",
  // `permission.replied` fires for every reply; the handler gates on `reject`.
  permissionDenied: "event:permission.replied",
} satisfies Partial<Record<HookEvent, string>>;

/**
 * Hook events supported by OpenCode V2 (OpenCode 2.x), bridged through a
 * generated `{ id, setup }` plugin. Only canonical events with a faithful V2
 * counterpart are listed — see `CANONICAL_TO_OPENCODE_V2_EVENT_NAMES`.
 *
 * Left out on purpose: `afterFileEdit` (`file.edited` is a V1-only legacy
 * event that OpenCode 2.x no longer publishes), `fileChanged`, `notification`
 * (no TUI toast event reaches plugins) and `userPromptExpansion` (the V2
 * command domain exposes no hook).
 *
 * @see https://opencode.ai/v2/docs/build/plugins/
 */
export const OPENCODE_V2_HOOK_EVENTS: readonly HookEvent[] = eventsOf(
  CANONICAL_TO_OPENCODE_V2_EVENT_NAMES,
);

/**
 * Map canonical camelCase event names to Pi Coding Agent extension event
 * names (snake_case).
 *
 * Mapping notes: `sessionEnd` → `session_shutdown` (fires on session
 * teardown), `beforeSubmitPrompt` → `input` (user input interception),
 * `preModelInvocation` → `context` (fires before each LLM call), and
 * `stop` → `agent_before_settle` (Pi v0.87.0+; the last actionable boundary
 * before a run settles, fired after automatic retries and compaction, so it
 * runs once per settle like Claude Code's Stop, and a command exiting with
 * code 2 can ask the agent to continue once). Older Pi never fires it, so a stop hook does
 * not run there; the notify-only `agent_end` it replaced fired before retries
 * and compaction too. Pi events without a faithful canonical counterpart
 * (e.g. `turn_start`, `agent_end`, `ui_prompt_end`) are intentionally
 * unmapped; the generated extension subscribes to `agent_settled` only to
 * reset the stop hook's continue-once guard.
 *
 * @see https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md
 */
export const CANONICAL_TO_PI_EVENT_NAMES: Record<string, string> = {
  sessionStart: "session_start",
  sessionEnd: "session_shutdown",
  preToolUse: "tool_call",
  postToolUse: "tool_result",
  // `tool_result` fires for every finished tool call and exposes
  // `event.isError`; the generated extension runs `postToolUseFailure`
  // handlers only when it is set. `postToolUse` is left as it was (it fires for
  // failed calls too), as it always has for Pi — changing that would silently
  // drop hook runs from existing configs.
  // Derived from `tool_result`, which carries `isError`; the generated handler
  // gates on it. See CANONICAL_TO_PI_EVENT_NAMES.
  postToolUseFailure: "tool_result",
  preModelInvocation: "context",
  // `message_end` fires for user, assistant, and toolResult messages; the
  // generated extension filters to assistant messages so the hook runs once
  // per finalized model response. It is the closer analogue than
  // `after_provider_response`, which fires before the stream body is consumed
  // and exposes only HTTP status/headers.
  postModelInvocation: "message_end",
  beforeSubmitPrompt: "input",
  // Pi v0.87.0 made `agent_before_settle` actionable: returning
  // `{ entries, continue: true }` runs one more model request. The generated
  // handler does that when a stop hook command exits with code 2, at most once
  // per settled run. https://github.com/earendil-works/pi/blob/v0.87.1/packages/coding-agent/src/core/extensions/types.ts
  // `agent_before_settle` (Pi v0.87.0+). See CANONICAL_TO_PI_EVENT_NAMES.
  stop: "agent_before_settle",
  // Pi has no built-in permission popup, so its only "waiting for user"
  // signal is `ui_prompt_start`, fired when an extension (Rulesync's or a
  // third party's) opens a blocking `ctx.ui.select/confirm/input/editor/custom`
  // prompt. It is narrower than Claude Code's `Notification` (nothing fires
  // for core Pi), and notification-only: handlers are best-effort and not
  // awaited, so a hook command can neither delay nor cancel the prompt.
  // Nested prompts coalesce into one span, so it fires once per span.
  // `ui_prompt_start` (Pi v0.84.4) fires when an extension opens a blocking
  // UI prompt — Pi's "waiting for user" signal. See CANONICAL_TO_PI_EVENT_NAMES.
  notification: "ui_prompt_start",
  preCompact: "session_before_compact",
  // Pi documents `session_compact` alongside `session_before_compact`, and
  // v0.79.10 gave both the same `reason` / `willRetry` metadata.
  postCompact: "session_compact",
} satisfies Partial<Record<HookEvent, string>>;

/**
 * Hook events supported by Pi Coding Agent, bridged through a generated
 * TypeScript extension (Pi has no static hook config file; its extension API
 * exposes lifecycle events instead).
 *
 * Only canonical events with a semantically faithful Pi extension event are
 * listed; see CANONICAL_TO_PI_EVENT_NAMES for the mapping.
 *
 * @see https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md
 */
export const PI_HOOK_EVENTS: readonly HookEvent[] = eventsOf(CANONICAL_TO_PI_EVENT_NAMES);

/**
 * Map canonical camelCase event names to oh-my-pi extension event names. They
 * are Pi's names (see CANONICAL_TO_PI_EVENT_NAMES) for the events oh-my-pi
 * kept, plus `session_stop` for `stop`. `sessionStart` handlers also
 * subscribe to `session_clear` (see `OMP_EXTENSION_DIALECT.extraEventNames`),
 * since oh-my-pi fires no `session_start` after `/clear`. Note that oh-my-pi runs
 * `session_shutdown` handlers with a 2-second budget, and fails a `tool_call`
 * closed when its handler exceeds `extensionHandlers.toolCallTimeoutMs`
 * (30 seconds by default).
 *
 * @see https://github.com/can1357/oh-my-pi/blob/40e9368ef0458fd9073329cdff4174895f91bc6b/docs/extensions.md
 */
export const CANONICAL_TO_OMP_EVENT_NAMES: Record<string, string> = {
  sessionStart: "session_start",
  sessionEnd: "session_shutdown",
  preToolUse: "tool_call",
  // `tool_result` carries `isError`; `postToolUseFailure` handlers gate on it.
  postToolUse: "tool_result",
  postToolUseFailure: "tool_result",
  preModelInvocation: "context",
  // Filtered to assistant messages by the generated handler, as for Pi.
  postModelInvocation: "message_end",
  beforeSubmitPrompt: "input",
  // oh-my-pi has no `agent_before_settle`; `session_stop` fires before a
  // main-session run settles and can ask for one more turn. See
  // `OMP_SESSION_STOP_BLOCKING_EVENT` in pi-extension-generator.ts.
  // `session_stop`, oh-my-pi's own stop event. See CANONICAL_TO_OMP_EVENT_NAMES.
  stop: "session_stop",
  preCompact: "session_before_compact",
  postCompact: "session_compact",
  // `before_subagent_spawn` (v18.2.11+) fires in the parent session once per
  // spawned child, carrying the agent name in `event.agent`, which the
  // matcher is tested against. Observe-only, like Claude Code's SubagentStart.
  subagentStart: "before_subagent_spawn",
  // `tool_approval_requested` fires when a tool call needs approval, before
  // the prompt is shown (and before a call without a UI is refused). Observe-only: the
  // handler cannot answer the prompt. `permissionRequest` tests its matcher
  // against the tool name; `notification` is Claude Code's
  // `permission_prompt` notification and tests it against that type.
  permissionRequest: "tool_approval_requested",
  notification: "tool_approval_requested",
} satisfies Partial<Record<HookEvent, string>>;

/**
 * Hook events supported by oh-my-pi (`omp`), Pi's fork, through the same
 * generated TypeScript extension. oh-my-pi keeps Pi's names for the events it
 * shares with Pi except `stop`: it has no `agent_before_settle`, so `stop` maps
 * to its own `session_stop` event instead. It has no `ui_prompt_start` either,
 * so `notification` rides on `tool_approval_requested`, its only "waiting for
 * the user" signal, as `permissionRequest` does; `subagentStart` maps to
 * `before_subagent_spawn`. See CANONICAL_TO_OMP_EVENT_NAMES.
 *
 * @see https://github.com/can1357/oh-my-pi/blob/v19.4.1/docs/extensions.md
 */
export const OMP_HOOK_EVENTS: readonly HookEvent[] = eventsOf(CANONICAL_TO_OMP_EVENT_NAMES);

/**
 * Map canonical camelCase event names to Gajae-Code extension event names.
 * Gajae-Code, a descendant of oh-my-pi, keeps oh-my-pi's names for the events
 * listed here, but it has neither `session_stop` nor `session_before_compact`:
 * `stop` maps to `agent_end`, the once-per-agent-loop event Gajae-Code's own
 * hook model treats as the stop overlap (observe-only, so a stop command cannot
 * continue the agent), and `preCompact` is not mapped (`session.compacting`
 * customizes the compaction prompt instead). `sessionStart` handlers also
 * subscribe to `session_context_clear` (Gajae-Code v0.22.4+, see
 * `GAJAECODE_EXTENSION_DIALECT.extraEventNames`), since Gajae-Code keeps the
 * session id on `/clear` and does not emit `session_start`.
 * Gajae-Code runs `tool_call` handlers without a timeout (a thrown error
 * blocks the tool), gives `session_shutdown` handlers 60 seconds and every
 * other handler 30 seconds.
 *
 * @see https://github.com/Yeachan-Heo/gajae-code/blob/main/packages/coding-agent/src/extensibility/extensions/types.ts
 * @see https://github.com/Yeachan-Heo/gajae-code/blob/main/packages/coding-agent/src/extensibility/extensions/runner.ts
 * @see https://github.com/Yeachan-Heo/gajae-code/blob/main/docs/hooks.md
 */
export const CANONICAL_TO_GAJAECODE_EVENT_NAMES: Record<string, string> = {
  sessionStart: "session_start",
  sessionEnd: "session_shutdown",
  preToolUse: "tool_call",
  // `tool_result` carries `isError`; `postToolUseFailure` handlers gate on it.
  postToolUse: "tool_result",
  postToolUseFailure: "tool_result",
  preModelInvocation: "context",
  // Filtered to assistant messages by the generated handler, as for Pi.
  postModelInvocation: "message_end",
  beforeSubmitPrompt: "input",
  stop: "agent_end",
  postCompact: "session_compact",
} satisfies Partial<Record<HookEvent, string>>;

/**
 * Hook events supported by Gajae-Code (`gajaecode`) through the same generated
 * TypeScript extension as Pi and oh-my-pi. See
 * CANONICAL_TO_GAJAECODE_EVENT_NAMES.
 */
export const GAJAECODE_HOOK_EVENTS: readonly HookEvent[] = eventsOf(
  CANONICAL_TO_GAJAECODE_EVENT_NAMES,
);

/**
 * Map canonical events to the DeepSeek Harness (`dsh`) seams the generated
 * Cordis plugin listens on. dsh has no hooks file: a native hook is a plugin
 * listening on typed events. `postToolUse` and `postToolUseFailure` share
 * `tools/post-execute`, which carries the outcome in `result.isError`;
 * `sessionStart` and `stop` run for the main agent only, since every subagent
 * has its own `agent/created` and `agent/turn-stopping` beside the
 * `subagent/start` and `subagent/end` pair.
 *
 * @see https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/docs/cookbook/extension-cookbook.md
 * @see https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/packages/core/tools/src/events.ts
 * @see https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/packages/core/agent/src/runtime-types.ts
 * @see https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.4/packages/subagent/subagent/src/index.ts
 */
const CANONICAL_TO_DSH_EVENT_NAMES = {
  sessionStart: "agent/created",
  beforeSubmitPrompt: "agent/pre-step",
  preToolUse: "tools/pre-execute",
  postToolUse: "tools/post-execute",
  postToolUseFailure: "tools/post-execute",
  stop: "agent/turn-stopping",
  subagentStart: "subagent/start",
  subagentStop: "subagent/end",
} satisfies Partial<Record<HookEvent, string>>;

/** Hook events supported by DeepSeek Harness through its generated Cordis plugin. */
export const DSH_HOOK_EVENTS: readonly HookEvent[] = eventsOf(CANONICAL_TO_DSH_EVENT_NAMES);

/**
 * The events whose `matcher` applies: the tool events test it against the tool
 * name, `sessionStart` against the session source (`startup`, `resume`, `clear`
 * or `compact`, as in Claude Code), and the subagent events against
 * `general-purpose`, since dsh names no kind of subagent.
 */
export const DSH_MATCHER_HOOK_EVENTS: readonly HookEvent[] = [
  "sessionStart",
  "preToolUse",
  "postToolUse",
  "postToolUseFailure",
  "subagentStart",
  "subagentStop",
];

/** Map canonical hook events to Amp Plugin API events. */
export const CANONICAL_TO_AMP_EVENT_NAMES: Record<string, string> = {
  sessionStart: "session.start",
  preToolUse: "tool.call",
  postToolUse: "tool.result",
  beforeSubmitPrompt: "agent.start",
  stop: "agent.end",
} satisfies Partial<Record<HookEvent, string>>;

/**
 * Hook events supported by Amp through its generated TypeScript Plugin API
 * adapter. Amp's `agent.start` / `agent.end` events describe the main agent
 * turn, not a subagent lifecycle, so they map to `beforeSubmitPrompt` / `stop`.
 *
 * @see https://ampcode.com/docs/plugin-api
 */
export const AMP_HOOK_EVENTS: readonly HookEvent[] = eventsOf(CANONICAL_TO_AMP_EVENT_NAMES);

/**
 * Map canonical hook events to Cline's hook script file names — the union of
 * the VS Code extension's `VALID_HOOK_TYPES` and the SDK/CLI's
 * `HookConfigFileName`, see {@link CLINE_HOOK_EVENTS}.
 */
export const CANONICAL_TO_CLINE_EVENT_NAMES: Record<string, string> = {
  sessionStart: "TaskStart",
  sessionEnd: "SessionShutdown",
  preToolUse: "PreToolUse",
  postToolUse: "PostToolUse",
  beforeSubmitPrompt: "UserPromptSubmit",
  preCompact: "PreCompact",
  notification: "Notification",
  taskCompleted: "TaskComplete",
  afterError: "TaskError",
  stopCancelled: "TaskCancel",
} satisfies Partial<Record<HookEvent, string>>;

/**
 * Hook events supported by Cline's file-based hooks. Cline resolves one
 * executable per lifecycle event from its hooks directory, and the accepted
 * event names come from two runtimes that read the same directory:
 *
 * - The VS Code extension fixes them in `VALID_HOOK_TYPES`
 *   (`apps/vscode/src/core/hooks/utils.ts`): `TaskStart`, `TaskResume`,
 *   `TaskCancel`, `TaskComplete`, `PreToolUse`, `PostToolUse`,
 *   `UserPromptSubmit`, `Notification` and `PreCompact`.
 * - The SDK/CLI fixes them in `HookConfigFileName`
 *   (`sdk/packages/core/src/hooks/hook-file-config.ts`), which drops
 *   `Notification` but adds `TaskError` (→ `agent_error`) and
 *   `SessionShutdown` (→ `session_shutdown`).
 *
 * This set is the union, because `.clinerules/hooks` is in both runtimes'
 * search paths and a script named for an event the running one does not know
 * is simply never spawned. That holds for unknown *names* only: for an event a
 * runtime does know, the SDK/CLI spawns both the extensionless script and its
 * `.ps1` twin, so each generated script opens with a guard that stands down on
 * the platform the other one owns — see `generateClineHookScript` and
 * `generateClineHookPowerShellScript`.
 *
 * `TaskCancel` is the shape of canonical `stopCancelled` (as Grok Build's
 * `StopCancelled` and Codex CLI's `Interrupt` are): both runtimes fire it
 * *instead of* `TaskComplete` when the run ends aborted — the VS Code
 * extension from `afterRun` when the result status is `aborted`, the SDK/CLI
 * as `agent_abort` — and neither lets the script cancel anything. `TaskResume`
 * has no canonical counterpart and stays unmapped rather than being
 * approximated by `sessionStart`, whose semantics differ.
 *
 * @see https://github.com/cline/cline/blob/main/apps/vscode/src/core/hooks/utils.ts
 * @see https://github.com/cline/cline/blob/main/sdk/packages/core/src/hooks/hook-file-config.ts
 */
export const CLINE_HOOK_EVENTS: readonly HookEvent[] = eventsOf(CANONICAL_TO_CLINE_EVENT_NAMES);

/**
 * Map canonical camelCase event names to Copilot camelCase.
 */
export const CANONICAL_TO_COPILOT_EVENT_NAMES: Record<string, string> = {
  sessionStart: "sessionStart",
  sessionEnd: "sessionEnd",
  beforeSubmitPrompt: "userPromptSubmitted",
  preToolUse: "preToolUse",
  postToolUse: "postToolUse",
  postToolUseFailure: "postToolUseFailure",
  stop: "agentStop",
  subagentStart: "subagentStart",
  subagentStop: "subagentStop",
  afterError: "errorOccurred",
  // On the cloud agent this fires only with trigger "auto" — there is no user
  // to request a manual compaction.
  preCompact: "preCompact",
  userPromptExpansion: "userPromptTransformed",
} satisfies Partial<Record<HookEvent, string>>;

/**
 * Hook events supported by GitHub Copilot (cloud coding agent).
 *
 * The events rulesync writes to `.github/hooks/*.json`:
 * `sessionStart`, `sessionEnd`, `userPromptSubmitted` ← `beforeSubmitPrompt`,
 * `preToolUse`, `postToolUse`, `postToolUseFailure`, `agentStop` ← `stop`,
 * `subagentStart`, `subagentStop`, `errorOccurred` ← `afterError`,
 * `preCompact`, and `userPromptTransformed` ← `userPromptExpansion`.
 *
 * `preCompact` and `subagentStart` are authorable because the unified hooks
 * reference's per-event "Cloud agent" column says both fire there. That column
 * is the authority for this set: the older cloud-agent concept page still
 * lists only the eight events this set began as, and re-narrowing to it would
 * undo that. `notification` and `permissionRequest` stay out because the same
 * column is explicit that they do not fire on the cloud agent.
 *
 * `postToolUseFailure` and `userPromptTransformed` are shared with
 * {@link COPILOTCLI_HOOK_EVENTS}; the same column records both as firing on the
 * cloud agent, so they are authorable here too. The event surfaces overlap but
 * the config surfaces do not: `copilot` emits `command` hooks only, while the
 * CLI adapter also handles `http` and `prompt`.
 *
 * @see https://docs.github.com/en/copilot/reference/hooks-reference
 */
export const COPILOT_HOOK_EVENTS: readonly HookEvent[] = eventsOf(CANONICAL_TO_COPILOT_EVENT_NAMES);

/**
 * Map Copilot camelCase event names to canonical camelCase.
 */
export const COPILOT_TO_CANONICAL_EVENT_NAMES: Record<string, string> = invertRecord(
  CANONICAL_TO_COPILOT_EVENT_NAMES,
);

/**
 * Map canonical camelCase event names to the GitHub Copilot CLI's wider event
 * surface. https://docs.github.com/en/copilot/reference/hooks-configuration
 */
export const CANONICAL_TO_COPILOTCLI_EVENT_NAMES: Record<string, string> = {
  sessionStart: "sessionStart",
  sessionEnd: "sessionEnd",
  beforeSubmitPrompt: "userPromptSubmitted",
  preToolUse: "preToolUse",
  postToolUse: "postToolUse",
  postToolUseFailure: "postToolUseFailure",
  stop: "agentStop",
  subagentStart: "subagentStart",
  subagentStop: "subagentStop",
  afterError: "errorOccurred",
  preCompact: "preCompact",
  permissionRequest: "permissionRequest",
  notification: "notification",
  // Mutation-only event that fires on the transformed prompt; the canonical
  // prompt-expansion event is the closest match (Qwen's `UserPromptExpansion`
  // maps to it too).
  // Copilot CLI's `userPromptTransformed` — a mutation-only hook that runs on
  // the transformed prompt and can rewrite the model-facing content. Same
  // concept as Qwen Code's `UserPromptExpansion`, so it reuses the existing
  // canonical `userPromptExpansion` event rather than adding a new one.
  userPromptExpansion: "userPromptTransformed",
  // Added in Copilot CLI v1.0.51 (2026-05-20). The canonical MCP pre-call event
  // maps to the CLI's `preMcpToolCall` hook.
  beforeMCPExecution: "preMcpToolCall",
} satisfies Partial<Record<HookEvent, string>>;

/**
 * Hook events supported by the GitHub Copilot CLI (`copilotcli-hooks.ts`).
 *
 * The CLI documents a wider event surface than the shared cloud-agent set, so
 * `copilotcli` diverges from {@link COPILOT_HOOK_EVENTS}. Full documented set:
 * `sessionStart`, `sessionEnd`, `userPromptSubmitted`, `preToolUse`,
 * `postToolUse`, `postToolUseFailure`, `agentStop`, `subagentStart`,
 * `subagentStop`, `errorOccurred`, `preCompact`, `permissionRequest`,
 * `notification`, `userPromptTransformed` ← `userPromptExpansion`,
 * `preMcpToolCall` ← `beforeMCPExecution`.
 *
 * `preMcpToolCall` (canonical `beforeMCPExecution`) was added in Copilot CLI
 * v1.0.51 (2026-05-20) for hook providers to control outgoing MCP request
 * metadata. https://github.com/github/copilot-cli/blob/main/changelog.md
 *
 * @see https://docs.github.com/en/copilot/reference/hooks-configuration
 */
export const COPILOTCLI_HOOK_EVENTS: readonly HookEvent[] = eventsOf(
  CANONICAL_TO_COPILOTCLI_EVENT_NAMES,
);

/** Map GitHub Copilot CLI event names back to canonical camelCase. */
export const COPILOTCLI_TO_CANONICAL_EVENT_NAMES: Record<string, string> = invertRecord(
  CANONICAL_TO_COPILOTCLI_EVENT_NAMES,
);

/**
 * Map canonical camelCase event names to Codex CLI PascalCase.
 */
export const CANONICAL_TO_CODEXCLI_EVENT_NAMES: Record<string, string> = {
  sessionStart: "SessionStart",
  // Added in Codex CLI 0.145.0 (PR #33895). Its matcher is the end reason and
  // its timeout is capped at 3s, but neither is modelled differently here:
  // the matcher is already a free string and the timeout is the tool's to
  // enforce. https://github.com/openai/codex/releases/tag/rust-v0.145.0
  sessionEnd: "SessionEnd",
  preToolUse: "PreToolUse",
  postToolUse: "PostToolUse",
  beforeSubmitPrompt: "UserPromptSubmit",
  stop: "Stop",
  // Codex's `Interrupt` (shipped in rust-v0.150.0) runs when the user
  // interrupts an active turn on the main thread; it never fires for idle
  // threads or subagents. Codex ignores any `matcher` on it, exactly as it
  // does on `Stop` and `UserPromptSubmit`, so it is forwarded as authored like
  // those two; command timeouts (1s default, capped at 3s) are the tool's to
  // enforce. https://learn.chatgpt.com/docs/hooks.md
  stopCancelled: "Interrupt",
  permissionRequest: "PermissionRequest",
  subagentStart: "SubagentStart",
  subagentStop: "SubagentStop",
  preCompact: "PreCompact",
  postCompact: "PostCompact",
  // Codex's `PreModelRequest` / `PostModelRequest` (shipped in rust-v0.164.0,
  // PR #55144) fire around every model request attempt, retries and subagent
  // requests included. They are observation-only: hook output cannot block the
  // request or change the model context. Codex ignores any `matcher` on them,
  // as on `Stop` and `UserPromptSubmit`, so they are forwarded as authored.
  // https://github.com/openai/codex/blob/rust-v0.164.0/codex-rs/hooks/src/events/common.rs
  preModelInvocation: "PreModelRequest",
  postModelInvocation: "PostModelRequest",
} satisfies Partial<Record<HookEvent, string>>;

/** Hook events supported by Codex CLI. */
export const CODEXCLI_HOOK_EVENTS: readonly HookEvent[] = eventsOf(
  CANONICAL_TO_CODEXCLI_EVENT_NAMES,
);

/**
 * Map Codex CLI PascalCase event names to canonical camelCase.
 */
export const CODEXCLI_TO_CANONICAL_EVENT_NAMES: Record<string, string> = invertRecord(
  CANONICAL_TO_CODEXCLI_EVENT_NAMES,
);

/**
 * Map canonical camelCase event names to Zero's camelCase events. Zero fires
 * `beforeTool` / `afterTool` (matcher = tool name), `sessionStart` /
 * `sessionEnd` (no matcher) and `specialistStart` / `specialistStop`
 * (matcher = specialist name).
 * @see https://github.com/Twigpine/zero/blob/main/docs/EXTENDING.md#4-hooks
 * @see https://github.com/Twigpine/zero/blob/main/internal/hooks/hooks.go
 */
export const CANONICAL_TO_ZERO_EVENT_NAMES: Record<string, string> = {
  preToolUse: "beforeTool",
  postToolUse: "afterTool",
  sessionStart: "sessionStart",
  sessionEnd: "sessionEnd",
  subagentStart: "specialistStart",
  subagentStop: "specialistStop",
} satisfies Partial<Record<HookEvent, string>>;

/** Hook events supported by Zero. */
export const ZERO_HOOK_EVENTS: readonly HookEvent[] = eventsOf(CANONICAL_TO_ZERO_EVENT_NAMES);

/** Canonical events on which Zero accepts a matcher. */
export const ZERO_MATCHER_EVENTS: readonly HookEvent[] = [
  "preToolUse",
  "postToolUse",
  "subagentStart",
  "subagentStop",
];

/** Map Zero event names to canonical camelCase. */
export const ZERO_TO_CANONICAL_EVENT_NAMES: Record<string, string> = invertRecord(
  CANONICAL_TO_ZERO_EVENT_NAMES,
);

/**
 * Map canonical camelCase event names to OpenBitFun PascalCase. OpenBitFun
 * implements the Codex hook contract with Codex's event names, minus the
 * events it does not dispatch (`Interrupt`, `PreModelRequest`,
 * `PostModelRequest`).
 * @see https://github.com/openBitFun/OpenBitFun/blob/main/docs/features/agent-hooks.md
 */
export const CANONICAL_TO_OPENBITFUN_EVENT_NAMES: Record<string, string> = {
  sessionStart: "SessionStart",
  sessionEnd: "SessionEnd",
  preToolUse: "PreToolUse",
  postToolUse: "PostToolUse",
  beforeSubmitPrompt: "UserPromptSubmit",
  stop: "Stop",
  permissionRequest: "PermissionRequest",
  subagentStart: "SubagentStart",
  subagentStop: "SubagentStop",
  preCompact: "PreCompact",
  postCompact: "PostCompact",
} satisfies Partial<Record<HookEvent, string>>;

/** Hook events supported by OpenBitFun. */
export const OPENBITFUN_HOOK_EVENTS: readonly HookEvent[] = eventsOf(
  CANONICAL_TO_OPENBITFUN_EVENT_NAMES,
);

/**
 * Map OpenBitFun PascalCase event names to canonical camelCase.
 */
export const OPENBITFUN_TO_CANONICAL_EVENT_NAMES: Record<string, string> = invertRecord(
  CANONICAL_TO_OPENBITFUN_EVENT_NAMES,
);

/**
 * Map canonical camelCase event names to the snake_case keys of OpenHands'
 * `.openhands/hooks.json` (its documented native spelling; the PascalCase
 * Claude Code names are accepted too and folded back on import).
 * @see https://docs.openhands.dev/openhands/usage/customization/hooks
 */
export const CANONICAL_TO_OPENHANDS_EVENT_NAMES: Record<string, string> = {
  preToolUse: "pre_tool_use",
  postToolUse: "post_tool_use",
  beforeSubmitPrompt: "user_prompt_submit",
  stop: "stop",
  sessionStart: "session_start",
  sessionEnd: "session_end",
} satisfies Partial<Record<HookEvent, string>>;

/** Hook events supported by OpenHands. */
export const OPENHANDS_HOOK_EVENTS: readonly HookEvent[] = eventsOf(
  CANONICAL_TO_OPENHANDS_EVENT_NAMES,
);

/**
 * Map OpenHands snake_case event keys to canonical camelCase.
 */
export const OPENHANDS_TO_CANONICAL_EVENT_NAMES: Record<string, string> = invertRecord(
  CANONICAL_TO_OPENHANDS_EVENT_NAMES,
);

/**
 * Map canonical camelCase event names to Goose PascalCase.
 */
export const CANONICAL_TO_GOOSE_EVENT_NAMES: Record<string, string> = {
  sessionStart: "SessionStart",
  sessionEnd: "SessionEnd",
  stop: "Stop",
  beforeSubmitPrompt: "UserPromptSubmit",
  preToolUse: "PreToolUse",
  postToolUse: "PostToolUse",
  postToolUseFailure: "PostToolUseFailure",
  beforeReadFile: "BeforeReadFile",
  afterFileEdit: "AfterFileEdit",
  beforeShellExecution: "BeforeShellExecution",
  afterShellExecution: "AfterShellExecution",
} satisfies Partial<Record<HookEvent, string>>;

/**
 * Hook events supported by Goose.
 *
 * Goose adopts the Open Plugins hooks spec: each plugin's `hooks/hooks.json`
 * maps PascalCase event names to matcher/handler arrays.
 *
 * Goose's `HookEvent` enum defines these 11 events plus `PreToolUseResult`
 * (added in v1.48.0), which has no canonical equivalent: it is authored under
 * the `goose.hooks` override block by its native name, emitted verbatim, and
 * imported back into that block. Notably the enum has NO
 * `SubagentStart`/`SubagentStop` arms — emitting them would write keys Goose
 * silently ignores, so `subagentStart`/`subagentStop` are intentionally
 * excluded here and from `CANONICAL_TO_GOOSE_EVENT_NAMES`.
 * @see https://github.com/aaif-goose/goose/blob/v1.48.0/crates/goose/src/hooks/mod.rs
 * @see https://goose-docs.ai/docs/guides/context-engineering/hooks/
 */
export const GOOSE_HOOK_EVENTS: readonly HookEvent[] = eventsOf(CANONICAL_TO_GOOSE_EVENT_NAMES);

/**
 * Map Goose PascalCase event names to canonical camelCase.
 */
export const GOOSE_TO_CANONICAL_EVENT_NAMES: Record<string, string> = invertRecord(
  CANONICAL_TO_GOOSE_EVENT_NAMES,
);

/**
 * Map canonical camelCase event names to the deepagents-cli Hooks v2
 * `HookEvent` values.
 *
 * Hooks v2 went GA in deepagents-code 0.1.52 (2026-08-04) and replaced the
 * legacy dot-notation names (`session.start`, `tool.use`, …) with these twelve
 * PascalCase members. The legacy list format is still read, but is scheduled for
 * removal on 2026-09-01 (`_LEGACY_HOOKS_REMOVAL_DATE` in `hooks/loading.py`).
 *
 * Canonical `contextOffload` has no v2 counterpart. Its legacy event
 * (`context.offload`) is gone, and folding it onto `PreCompact` would silently
 * merge two distinct canonical events into one — so it is dropped for
 * deepagents instead, and reported by the hooks processor as an unsupported
 * event like any other.
 *
 * @see https://github.com/langchain-ai/deepagents `libs/code/deepagents_code/hooks/models/domain.py`
 */
export const CANONICAL_TO_DEEPAGENTS_EVENT_NAMES: Record<string, string> = {
  sessionStart: "SessionStart",
  beforeSubmitPrompt: "UserPromptSubmit",
  sessionEnd: "SessionEnd",
  permissionRequest: "PermissionRequest",
  notification: "Notification",
  preToolUse: "PreToolUse",
  postToolUse: "PostToolUse",
  postToolUseFailure: "PostToolUseFailure",
  preCompact: "PreCompact",
  stop: "Stop",
  subagentStart: "SubagentStart",
  subagentStop: "SubagentStop",
};

/**
 * Map deepagents-cli `HookEvent` values to canonical camelCase.
 */
export const DEEPAGENTS_TO_CANONICAL_EVENT_NAMES: Record<string, string> = invertRecord(
  CANONICAL_TO_DEEPAGENTS_EVENT_NAMES,
);

/**
 * The legacy dot-notation event names deepagents-cli used before Hooks v2.
 * Kept for the read-only import path so a `hooks.json` still in the old format
 * round-trips into canonical events instead of being silently discarded.
 */
export const DEEPAGENTS_LEGACY_TO_CANONICAL_EVENT_NAMES: Record<string, string> = {
  "session.start": "sessionStart",
  "session.end": "sessionEnd",
  "user.prompt": "beforeSubmitPrompt",
  "permission.request": "permissionRequest",
  "tool.use": "preToolUse",
  "tool.result": "postToolUse",
  "tool.error": "postToolUseFailure",
  "task.complete": "stop",
  "context.compact": "preCompact",
  "context.offload": "contextOffload",
  "input.required": "notification",
};

/**
 * Map canonical camelCase event names to Kiro CLI camelCase.
 * Kiro CLI uses its own event naming: agentSpawn, userPromptSubmit, preToolUse,
 * postToolUse, stop. Both `sessionEnd` and `stop` canonical events map to
 * kiro's `stop`.
 */
export const CANONICAL_TO_KIRO_EVENT_NAMES: Record<string, string> = {
  sessionStart: "agentSpawn",
  sessionEnd: "stop",
  beforeSubmitPrompt: "userPromptSubmit",
  preToolUse: "preToolUse",
  postToolUse: "postToolUse",
  stop: "stop",
} satisfies Partial<Record<HookEvent, string>>;

/**
 * Hook events supported by the embedded agent-config hook format, which only
 * the deprecated `kiro` alias still writes. See {@link KIRO_IDE_HOOK_EVENTS}
 * for the standalone format both Kiro products read today.
 */
export const KIRO_HOOK_EVENTS: readonly HookEvent[] = eventsOf(CANONICAL_TO_KIRO_EVENT_NAMES);

/**
 * Native event keys of the embedded agent-config hook format, as listed by the
 * Kiro CLI 3.0 migration guide's old-format column: `agentSpawn`,
 * `userPromptSubmit`, `preToolUse`, `postToolUse`, `fileEdited`, `fileCreated`
 * and `agentStop`/`stop`. Two of them (`fileEdited`, `fileCreated`) have no
 * canonical equivalent, so they exist only here.
 *
 * The `kiro` override block is shared with the standalone-format targets, whose
 * trigger vocabulary is different, so the alias writer uses this list to decide
 * what it can express.
 * @see https://kiro.dev/docs/cli/v3/hooks-migration/
 */
export const KIRO_AGENT_CONFIG_NATIVE_EVENT_NAMES: readonly string[] = [
  "agentSpawn",
  "userPromptSubmit",
  "preToolUse",
  "postToolUse",
  "fileEdited",
  "fileCreated",
  "agentStop",
  "stop",
];

/**
 * Old agent-config event keys mapped to their standalone v1 trigger, so a
 * `kiro.hooks` block authored in the deprecated spelling still emits a valid
 * trigger for the `kiro-cli` / `kiro-ide` targets that read the same block.
 * The migration guide states the old names "map directly to their newer
 * equivalents" and spells out `agentSpawn` → `SessionStart` and `fileEdited` →
 * `PostFileSave`; the rest are the same event under the v1 casing.
 * @see https://kiro.dev/docs/cli/v3/hooks-migration/
 */
export const KIRO_LEGACY_TO_KIRO_IDE_TRIGGER_NAMES: Record<string, string> = {
  agentSpawn: "SessionStart",
  userPromptSubmit: "UserPromptSubmit",
  preToolUse: "PreToolUse",
  postToolUse: "PostToolUse",
  fileEdited: "PostFileSave",
  fileCreated: "PostFileCreate",
  agentStop: "Stop",
  stop: "Stop",
};

/**
 * Map Kiro CLI camelCase event names to canonical camelCase.
 */
export const KIRO_TO_CANONICAL_EVENT_NAMES: Record<string, string> = invertRecord(
  CANONICAL_TO_KIRO_EVENT_NAMES,
);

/**
 * Map canonical camelCase event names to Kiro IDE PascalCase triggers.
 *
 * Only the canonical lifecycle events with a clean IDE equivalent are mapped.
 * Unknown keys (e.g. IDE-only `PostFileSave`/`PreTaskExec` set via the shared
 * `kiro` override block) pass through unchanged.
 * @see https://kiro.dev/docs/hooks/types/
 */
export const CANONICAL_TO_KIRO_IDE_EVENT_NAMES: Record<string, string> = {
  sessionStart: "SessionStart",
  // CLI V3 only; see the note on KIRO_IDE_HOOK_EVENTS.
  sessionEnd: "SessionEnd",
  beforeSubmitPrompt: "UserPromptSubmit",
  preToolUse: "PreToolUse",
  postToolUse: "PostToolUse",
  permissionRequest: "PermissionRequest",
  // Kiro IDE 1.4.121+ and CLI V3 3.1.0+; neither takes a matcher.
  preCompact: "PreCompact",
  postCompact: "PostCompact",
  stop: "Stop",
  // CLI V3 only (3.6.0+); the matcher is a regex on the subagent's agent name.
  subagentStop: "SubagentStop",
} satisfies Partial<Record<HookEvent, string>>;

/**
 * Hook events supported by Kiro's standalone hooks format
 * (`.kiro/hooks/*.json` v1), which the Kiro IDE and Kiro CLI 3.0 both read.
 *
 * Kiro exposes PascalCase triggers. rulesync maps the canonical lifecycle
 * events that have a clean 1:1 equivalent: `SessionStart`, `Stop`,
 * `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `PermissionRequest`
 * (Kiro IDE 1.4.236+ and CLI V3 3.4.0+; it takes a Pre Tool Use–style tool
 * matcher), `PreCompact` / `PostCompact` (Kiro IDE 1.4.121+ and CLI V3
 * 3.1.0+; no matcher. The docs spell these trigger IDs for the CLI and show
 * only the "Pre Compaction" / "Post Compaction" editor labels for the IDE, so
 * the shared file uses the CLI IDs), and the two CLI V3-only triggers
 * `SessionEnd` and `SubagentStop` (CLI 3.6.0+; its matcher is a regex on the
 * subagent's agent name).
 *
 * The CLI-only triggers are in this one shared list rather than in a
 * `kiro-cli`-only one on purpose: `kiro-cli` and `kiro-ide` write the very same
 * `.kiro/hooks/rulesync.json`, so a per-target event list would make that
 * file's content depend on which target was generated last. The kiro.dev
 * availability table marks both unsupported in the IDE (it does not say how
 * the IDE treats such an entry), so generating `kiro-ide` warns about them
 * instead of skipping them — the same way the IDE-only triggers below already
 * sat in the shared file before CLI V3 adopted them.
 *
 * Kiro also documents
 * file-event (`PostFileCreate`/`PostFileSave`/`PostFileDelete`) and spec-task
 * (`PreTaskExec`/`PostTaskExec`) triggers that have no canonical equivalent;
 * those can still be emitted verbatim via the shared `kiro` override block
 * (unknown event keys pass through unchanged).
 * @see https://kiro.dev/docs/hooks/types/
 */
export const KIRO_IDE_HOOK_EVENTS: readonly HookEvent[] = eventsOf(
  CANONICAL_TO_KIRO_IDE_EVENT_NAMES,
);

/**
 * Map Kiro IDE PascalCase trigger names to canonical camelCase.
 */
export const KIRO_IDE_TO_CANONICAL_EVENT_NAMES: Record<string, string> = invertRecord(
  CANONICAL_TO_KIRO_IDE_EVENT_NAMES,
);

/**
 * Map canonical camelCase event names to GitLab Duo CLI PascalCase.
 */
export const CANONICAL_TO_GITLABDUO_EVENT_NAMES: Record<string, string> = {
  sessionStart: "SessionStart",
  preToolUse: "PreToolUse",
  sessionEnd: "SessionEnd",
} satisfies Partial<Record<HookEvent, string>>;

/**
 * Hook events supported by the GitLab Duo CLI. `SessionStart` is documented;
 * `PreToolUse` and `SessionEnd` ship in gitlab-lsp (`HOOK_EVENT_NAMES`, v9.28.0+)
 * but are not on docs.gitlab.com yet. The optional regex matcher filters on the
 * session source (`startup`, `resume`) for `SessionStart`, on `tool_name` for
 * `PreToolUse`, and on the end reason for `SessionEnd`. Only `type: "command"`
 * hooks are supported.
 * @see https://docs.gitlab.com/user/gitlab_duo_cli/customize/
 * @see https://gitlab.com/gitlab-org/editor-extensions/gitlab-lsp/-/blob/v9.28.0/packages/core/hooks/src/schema.ts
 */
export const GITLABDUO_HOOK_EVENTS: readonly HookEvent[] = eventsOf(
  CANONICAL_TO_GITLABDUO_EVENT_NAMES,
);

/**
 * Map GitLab Duo CLI PascalCase event names to canonical camelCase.
 */
export const GITLABDUO_TO_CANONICAL_EVENT_NAMES: Record<string, string> = invertRecord(
  CANONICAL_TO_GITLABDUO_EVENT_NAMES,
);

/**
 * Map canonical camelCase event names to Junie PascalCase.
 * Junie reuses the same PascalCase names as Claude for the events it supports.
 */
export const CANONICAL_TO_JUNIE_EVENT_NAMES: Record<string, string> = {
  sessionStart: "SessionStart",
  modelResolve: "ModelResolve",
  beforeSubmitPrompt: "UserPromptSubmit",
  preToolUse: "PreToolUse",
  postToolUse: "PostToolUse",
  stop: "Stop",
  stopFailure: "StopFailure",
  permissionRequest: "PermissionRequest",
  sessionEnd: "SessionEnd",
} satisfies Partial<Record<HookEvent, string>>;

/**
 * Hook events supported by JetBrains Junie CLI.
 *
 * Junie CLI exposes nine lifecycle events under the `"hooks"` key of
 * `~/.junie/config.json`: `SessionStart`, `ModelResolve`, `UserPromptSubmit`,
 * `PreToolUse`, `PostToolUse`, `Stop`, `StopFailure`, `PermissionRequest`, and
 * `SessionEnd`. Matchers apply to `SessionStart` (source), `ModelResolve`
 * (workflow phase), `PreToolUse` and `PostToolUse` (tool name), `StopFailure`
 * (error type), `PermissionRequest` (tool name), and `SessionEnd` (reason);
 * `UserPromptSubmit` and `Stop` are matcher-less and always run. Every event
 * runs `type: "command"` hooks; `ModelResolve` also runs in-process
 * `type: "model"` hooks. Project-local hooks are ignored for safety.
 * @see https://junie.jetbrains.com/docs/junie-cli-hooks.html
 */
export const JUNIE_HOOK_EVENTS: readonly HookEvent[] = eventsOf(CANONICAL_TO_JUNIE_EVENT_NAMES);

/**
 * Map Junie PascalCase event names to canonical camelCase.
 */
export const JUNIE_TO_CANONICAL_EVENT_NAMES: Record<string, string> = invertRecord(
  CANONICAL_TO_JUNIE_EVENT_NAMES,
);

/**
 * Map canonical camelCase event names to Mistral Vibe snake_case.
 *
 * The canonical `stop` and `subagentStop` events both map to Vibe's
 * `post_agent` (fires after every assistant turn ending without pending tool
 * calls); the adapter tells them apart with the hook's `match` on the agent
 * name (`main` for the main agent). v3.1.1 added `pre_agent`, `notification`,
 * `session_start` and `session_end`, and v3.1.3 added `pre_llm` and
 * `post_llm`.
 *
 * These are the v2.21.0+ names; the pre-2.21.0 spellings (`before_tool`,
 * `after_tool`, `post_agent_turn`) are rejected by Vibe's strict `HookType`
 * enum.
 * @see https://github.com/mistralai/mistral-vibe/blob/v3.1.3/vibe/core/hooks/models.py
 */
export const CANONICAL_TO_VIBE_EVENT_NAMES: Record<string, string> = {
  preToolUse: "pre_tool",
  postToolUse: "post_tool",
  stop: "post_agent",
  subagentStop: "post_agent",
  beforeSubmitPrompt: "pre_agent",
  notification: "notification",
  sessionStart: "session_start",
  sessionEnd: "session_end",
  preModelInvocation: "pre_llm",
  postModelInvocation: "post_llm",
} satisfies Partial<Record<HookEvent, string>>;

/**
 * Hook events supported by Mistral Vibe (mistral-vibe).
 *
 * Vibe reads hooks from `.vibe/hooks.toml`: `pre_tool` ← `preToolUse`,
 * `post_tool` ← `postToolUse`, `post_agent` ← `stop` / `subagentStop`,
 * `pre_agent` ← `beforeSubmitPrompt`, `notification` ← `notification`,
 * `session_start` ← `sessionStart`, `session_end` ← `sessionEnd`, `pre_llm` ←
 * `preModelInvocation` and `post_llm` ← `postModelInvocation`.
 *
 * `post_agent`, `pre_agent`, `pre_llm` and `post_llm` take a `match` on the
 * agent whose turn it is: the reserved alias `main` selects the main agent, so
 * canonical `stop` and `beforeSubmitPrompt` are written with `match = "main"`.
 * `session_start` matches the source (`startup` / `resume` / `clear` /
 * `fork`), `session_end` the reason (`exit` / `clear` / `other`) and
 * `notification` the notification type (`approval_requested` /
 * `question_asked` / `turn_completed` / `turn_failed`). The `strict` flag is
 * valid on `pre_tool`, `post_tool`, `pre_agent`, `pre_llm` and `post_llm`
 * (`STRICT_HOOK_TYPES`). Only `type: "command"` hooks are relevant.
 *
 * v2.21.0 graduated hooks from experimental and renamed all three original
 * types (`before_tool` → `pre_tool`, `after_tool` → `post_tool`,
 * `post_agent_turn` → `post_agent`). `HookType` is a strict enum, so an entry
 * using an old name is rejected outright and reported as a `HookConfigIssue`.
 * @see https://github.com/mistralai/mistral-vibe/blob/v3.1.3/vibe/core/hooks/models.py
 * @see https://github.com/mistralai/mistral-vibe/blob/v3.1.3/vibe/plugins/builtins/vibe/skills/vibe/SKILL.md
 */
export const VIBE_HOOK_EVENTS: readonly HookEvent[] = eventsOf(CANONICAL_TO_VIBE_EVENT_NAMES);

/**
 * Map Mistral Vibe snake_case event names to canonical camelCase.
 *
 * The pre-2.21.0 spellings are accepted alongside the current ones. Vibe's
 * strict `HookType` enum rejects a file that still uses them, so such a file is
 * already dead on disk; reading it here and emitting the renamed spelling is
 * what repairs it, whereas leaving the old name unmapped would route the hook
 * into a tool override block and lose the event.
 */
export const VIBE_TO_CANONICAL_EVENT_NAMES: Record<string, string> = {
  ...invertRecord(CANONICAL_TO_VIBE_EVENT_NAMES),
  // `post_agent` is shared by `stop` and `subagentStop`; the adapter picks
  // `subagentStop` from a non-`main` `match`, so the default is `stop`.
  post_agent: "stop",
  before_tool: "preToolUse",
  after_tool: "postToolUse",
  post_agent_turn: "stop",
};

/**
 * Map canonical camelCase event names to Codewhale snake_case.
 *
 * `stop` → `turn_end` (after each completed turn), `stopFailure` →
 * `session_error` (a turn that ends in a terminal failure), and `afterError`
 * → `on_error`. `preCompact` → `pre_compact` needs Codewhale v0.10.5 or later:
 * an older release rejects a hooks file naming an event it does not know and
 * then loads none of its hooks.
 * @see https://github.com/codewhale-hq/Codewhale/blob/v0.10.5/docs/HOOKS.md
 * @see https://github.com/codewhale-hq/Codewhale/blob/v0.10.5/crates/config/src/hooks.rs
 */
export const CANONICAL_TO_CODEWHALE_EVENT_NAMES: Record<string, string> = {
  sessionStart: "session_start",
  sessionEnd: "session_end",
  stop: "turn_end",
  beforeSubmitPrompt: "message_submit",
  preToolUse: "tool_call_before",
  postToolUse: "tool_call_after",
  afterError: "on_error",
  subagentStart: "subagent_spawn",
  subagentStop: "subagent_complete",
  stopFailure: "session_error",
  preCompact: "pre_compact",
} satisfies Partial<Record<HookEvent, string>>;

/**
 * Hook events supported by Codewhale.
 *
 * Codewhale fires sixteen snake_case events from `[[hooks]]` entries in
 * `~/.codewhale/config.toml` (`[hooks]` table) and the workspace
 * `.codewhale/hooks.toml`. The eleven below have a canonical counterpart; the
 * rest (`mode_change`, `shell_env`, `session_idle`, `waiting_for_user`,
 * `session_busy`) have none. Only the tool-context events (`tool_call_before`,
 * `tool_call_after`, `on_error`) accept a `tool_name` condition, which is what
 * a canonical matcher becomes.
 * @see https://github.com/codewhale-hq/Codewhale/blob/v0.10.5/docs/HOOKS.md
 * @see https://github.com/codewhale-hq/Codewhale/blob/v0.10.5/crates/config/src/hooks.rs
 */
export const CODEWHALE_HOOK_EVENTS: readonly HookEvent[] = eventsOf(
  CANONICAL_TO_CODEWHALE_EVENT_NAMES,
);

/** Map Codewhale snake_case event names to canonical camelCase. */
export const CODEWHALE_TO_CANONICAL_EVENT_NAMES: Record<string, string> = invertRecord(
  CANONICAL_TO_CODEWHALE_EVENT_NAMES,
);

/**
 * Canonical -> Crush event names. Crush spells its events the Claude Code
 * way (`PreToolUse`), but names the turn events `TurnStart` (Claude Code's
 * `UserPromptSubmit`) and `TurnEnd` (Claude Code's `Stop`), and the
 * user-cancelled turn `Interrupt`.
 * @see https://github.com/charmbracelet/crush/blob/v0.99.0/docs/hooks/README.md
 */
export const CANONICAL_TO_CRUSH_EVENT_NAMES: Record<string, string> = {
  preToolUse: "PreToolUse",
  postToolUse: "PostToolUse",
  postToolUseFailure: "PostToolUseFailure",
  permissionRequest: "PermissionRequest",
  sessionStart: "SessionStart",
  sessionEnd: "SessionEnd",
  beforeSubmitPrompt: "TurnStart",
  stop: "TurnEnd",
  stopFailure: "StopFailure",
  stopCancelled: "Interrupt",
  preCompact: "PreCompact",
  postCompact: "PostCompact",
} satisfies Partial<Record<HookEvent, string>>;

/**
 * Hook events supported by Crush.
 *
 * Crush v0.99.0 fires 13 events under its `hooks` config block (Claude
 * Code-compatible payload; `matcher` is a regex on the tool name and is only
 * accepted on tool events). Twelve of them have a canonical counterpart;
 * `PermissionResult` has none and is authored under the `crush.hooks`
 * override.
 * @see https://github.com/charmbracelet/crush/blob/v0.99.0/docs/hooks/README.md
 * @see https://github.com/charmbracelet/crush/blob/v0.99.0/internal/hooks/events.go
 */
export const CRUSH_HOOK_EVENTS: readonly HookEvent[] = eventsOf(CANONICAL_TO_CRUSH_EVENT_NAMES);

/**
 * Crush events that carry a tool call, the only ones whose hooks may set a
 * `matcher` (Crush's `EventHasTool`). A matcher on any other event makes
 * Crush reject the whole config at load time.
 * @see https://github.com/charmbracelet/crush/blob/v0.99.0/internal/config/hooks.go
 */
export const CRUSH_TOOL_EVENTS: readonly string[] = [
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "PermissionRequest",
  "PermissionResult",
];

export const CRUSH_TO_CANONICAL_EVENT_NAMES: Record<string, string> = invertRecord(
  CANONICAL_TO_CRUSH_EVENT_NAMES,
);

/**
 * Map canonical camelCase event names to Qwen Code PascalCase.
 *
 * Qwen Code reuses the same Claude-style PascalCase event names for the events
 * it shares, but its supported set differs from both Claude and Gemini CLI.
 * @see https://github.com/QwenLM/qwen-code/blob/main/docs/users/features/hooks.md
 */
export const CANONICAL_TO_QWENCODE_EVENT_NAMES: Record<string, string> = {
  sessionStart: "SessionStart",
  sessionEnd: "SessionEnd",
  preToolUse: "PreToolUse",
  postToolUse: "PostToolUse",
  postToolUseFailure: "PostToolUseFailure",
  postToolBatch: "PostToolBatch",
  beforeSubmitPrompt: "UserPromptSubmit",
  userPromptExpansion: "UserPromptExpansion",
  stop: "Stop",
  subagentStart: "SubagentStart",
  subagentStop: "SubagentStop",
  stopFailure: "StopFailure",
  preCompact: "PreCompact",
  postCompact: "PostCompact",
  permissionRequest: "PermissionRequest",
  permissionDenied: "PermissionDenied",
  notification: "Notification",
  instructionsLoaded: "InstructionsLoaded",
  todoCreated: "TodoCreated",
  todoCompleted: "TodoCompleted",
  messageDisplay: "MessageDisplay",
  sessionDelete: "SessionDelete",
  fileChanged: "FileChanged",
};

/**
 * Map Qwen Code PascalCase event names to canonical camelCase.
 */
export const QWENCODE_TO_CANONICAL_EVENT_NAMES: Record<string, string> = invertRecord(
  CANONICAL_TO_QWENCODE_EVENT_NAMES,
);

/**
 * Map canonical camelCase event names to Reasonix PascalCase.
 * Reasonix explicitly mirrors Claude Code's hooks model, so it reuses the same
 * PascalCase names for the events rulesync maps.
 * @see https://github.com/esengine/DeepSeek-Reasonix/blob/main-v2/docs/DESKTOP_HOOKS.zh-CN.md
 */
export const CANONICAL_TO_REASONIX_EVENT_NAMES: Record<string, string> = {
  preToolUse: "PreToolUse",
  postToolUse: "PostToolUse",
  postToolUseFailure: "PostToolUseFailure",
  permissionRequest: "PermissionRequest",
  beforeSubmitPrompt: "UserPromptSubmit",
  stop: "Stop",
  stopFailure: "StopFailure",
  sessionStart: "SessionStart",
  sessionEnd: "SessionEnd",
  subagentStop: "SubagentStop",
  postModelInvocation: "PostLLMCall",
  notification: "Notification",
  preCompact: "PreCompact",
} satisfies Partial<Record<HookEvent, string>>;

/**
 * Hook events supported by Reasonix.
 *
 * Reasonix's `.reasonix/settings.json` (project) / `~/.reasonix/settings.json`
 * (global) accepts the thirteen events declared in `internal/hook/hook.go`
 * (`var Events`): `PreToolUse`, `PostToolUse`, `PostToolUseFailure`,
 * `PermissionRequest`, `UserPromptSubmit`, `Stop`, `StopFailure`,
 * `PostLLMCall`, `SessionStart`, `SessionEnd`, `SubagentStop`, `Notification`,
 * `PreCompact`. The zh-CN desktop hooks page documents only ten of them, so the
 * source file is the authoritative list. All thirteen have a clean canonical
 * equivalent and are mapped: `PreToolUse`, `PostToolUse`,
 * `PostToolUseFailure`, `PermissionRequest`, `UserPromptSubmit` ←
 * `beforeSubmitPrompt`, `Stop`, `StopFailure`, `SessionStart`, `SessionEnd`,
 * `SubagentStop`, `PostLLMCall` ← `postModelInvocation`, `Notification` ←
 * `notification`, and `PreCompact` ← `preCompact`.
 * `match` (Reasonix's matcher field name) is honored on the four tool-scoped
 * events (`PreToolUse`, `PostToolUse`, `PostToolUseFailure`,
 * `PermissionRequest` — `UsesToolMatcher` in `internal/hook/inspect.go`) and
 * ignored everywhere else.
 * @see https://github.com/esengine/DeepSeek-Reasonix/blob/main-v2/internal/hook/hook.go
 * @see https://github.com/esengine/DeepSeek-Reasonix/blob/main-v2/docs/DESKTOP_HOOKS.zh-CN.md
 */
export const REASONIX_HOOK_EVENTS: readonly HookEvent[] = eventsOf(
  CANONICAL_TO_REASONIX_EVENT_NAMES,
);

/**
 * Map Reasonix PascalCase event names to canonical camelCase.
 */
export const REASONIX_TO_CANONICAL_EVENT_NAMES: Record<string, string> = invertRecord(
  CANONICAL_TO_REASONIX_EVENT_NAMES,
);

/**
 * Map canonical camelCase event names to Grok Build PascalCase.
 * Grok Build reuses the same Claude-style PascalCase event names, so each
 * canonical arm maps to its PascalCase equivalent.
 * @see https://docs.x.ai/build/features/hooks
 */
export const CANONICAL_TO_GROKBUILD_EVENT_NAMES: Record<string, string> = {
  sessionStart: "SessionStart",
  sessionEnd: "SessionEnd",
  beforeSubmitPrompt: "UserPromptSubmit",
  preToolUse: "PreToolUse",
  postToolUse: "PostToolUse",
  postToolUseFailure: "PostToolUseFailure",
  permissionDenied: "PermissionDenied",
  stop: "Stop",
  stopFailure: "StopFailure",
  // Runs instead of `stop` when a turn ends without completing (user interrupt,
  // `max_turns`, no-progress bail-out, declined permission prompt), so a `stop`
  // hook alone no longer covers interrupted turns. Observe-only, and
  // matcher-capable (the matcher tests `reason`).
  stopCancelled: "StopCancelled",
  notification: "Notification",
  subagentStart: "SubagentStart",
  subagentStop: "SubagentStop",
  preCompact: "PreCompact",
  postCompact: "PostCompact",
} satisfies Partial<Record<HookEvent, string>>;

/**
 * Hook events supported by Grok Build (xAI).
 *
 * Grok Build documents a Claude-Code-compatible hooks surface with fourteen
 * PascalCase events, all of which map 1:1 onto an existing canonical arm:
 * `SessionStart`, `SessionEnd`, `UserPromptSubmit` ← `beforeSubmitPrompt`,
 * `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `PermissionDenied`,
 * `Stop`, `StopFailure`, `Notification`, `SubagentStart`, `SubagentStop`,
 * `PreCompact`, `PostCompact`. A `matcher` (a regex tested against the tool
 * name) is meaningful only on the tool-name events (`PreToolUse`, `PostToolUse`,
 * `PostToolUseFailure`, `PermissionDenied`), matching Claude Code's semantics;
 * the remaining lifecycle events are matcher-less.
 * @see https://docs.x.ai/build/features/hooks
 */
export const GROKBUILD_HOOK_EVENTS: readonly HookEvent[] = eventsOf(
  CANONICAL_TO_GROKBUILD_EVENT_NAMES,
);

/**
 * Map Grok Build PascalCase event names to canonical camelCase.
 */
export const GROKBUILD_TO_CANONICAL_EVENT_NAMES: Record<string, string> = invertRecord(
  CANONICAL_TO_GROKBUILD_EVENT_NAMES,
);
