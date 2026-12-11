import { HooksConfig } from "../../types/hooks.js";
import { buildBlockReasonSanitizerLines } from "./hook-block-reason.js";
import { sanitizeMatcherRegex } from "./hook-matcher-regex.js";
import { hookTimingOf } from "./opencode-style-generator.js";

/**
 * Pi extension events fired per tool invocation; handlers for these receive
 * `event.toolName` and honor the canonical hook `matcher` as a regex on it.
 */
const PI_TOOL_EVENTS = new Set(["tool_call", "tool_result"]);

/**
 * Pi extension events that fire for every message role (user, assistant,
 * toolResult). The generated handler gates these on the assistant role so a
 * `postModelInvocation` hook runs once per finalized model response rather
 * than for every message in the conversation.
 */
const PI_ASSISTANT_MESSAGE_EVENTS = new Set(["message_end"]);

/**
 * Canonical events whose Pi event also fires when nothing went wrong. Pi's
 * `tool_result` fires for every finished tool call and exposes `event.isError`,
 * so a `postToolUseFailure` handler is gated on that flag while a `postToolUse`
 * handler on the same Pi event runs regardless.
 *
 * @see https://github.com/earendil-works/pi/blob/v0.85.1/packages/coding-agent/docs/extensions.md#tool_result
 */
const PI_ERROR_GATED_CANONICAL_EVENTS = new Set(["postToolUseFailure"]);

/**
 * What a handler's canonical `matcher` is tested against: the tool name (Pi's
 * and its canonical Claude Code name), the spawned agent's name, or the
 * notification type Claude Code reports for a permission prompt.
 */
type MatcherSubject = "tool" | "agent" | "permissionPrompt";

/**
 * Observe-only oh-my-pi events that are not tool events, keyed by
 * `<canonical event>:<host event>` (so Pi's `notification` → `ui_prompt_start`
 * is not affected), with what the matcher is tested against and the
 * `hook_event_name` of the stdin payload. Both events are awaited by oh-my-pi
 * within its 30-second extension handler budget, so a slow command delays the
 * spawn or the approval prompt until then.
 *
 * @see https://github.com/can1357/oh-my-pi/blob/v19.4.1/docs/extensions.md
 * @see https://github.com/can1357/oh-my-pi/blob/v19.4.1/packages/coding-agent/src/extensibility/extensions/types.ts
 */
const OBSERVED_HOST_EVENTS: Record<string, { matcherSubject: MatcherSubject; payload: string }> = {
  "subagentStart:before_subagent_spawn": { matcherSubject: "agent", payload: "SubagentStart" },
  "permissionRequest:tool_approval_requested": {
    matcherSubject: "tool",
    payload: "PermissionRequest",
  },
  "notification:tool_approval_requested": {
    matcherSubject: "permissionPrompt",
    payload: "Notification",
  },
};

/**
 * `tool_call` is Pi's tool gate. Its return contract is
 * `{ block: true, reason?: string, terminate?: boolean }`.
 *
 * @see https://github.com/earendil-works/pi/blob/v0.84.3/packages/coding-agent/docs/extensions.md#tool_call
 */
const PI_BLOCKING_EVENT = "tool_call";

/**
 * `input` is Pi's prompt-submission gate. A handler that returns
 * `{ action: "handled" }` skips the agent entirely for that prompt (the first
 * handler returning it wins), which is how a canonical `beforeSubmitPrompt`
 * hook cancels a prompt on the other hook-capable targets. `handled` carries
 * no reason field, so the failure text is reported through the extension
 * context instead.
 *
 * @see https://github.com/earendil-works/pi/blob/v0.84.3/packages/coding-agent/docs/extensions.md#input
 */
const PI_PROMPT_BLOCKING_EVENT = "input";

/**
 * `agent_before_settle` (Pi v0.87.0+) is the last actionable boundary before a
 * run settles. Returning `{ entries, continue: true }` persists the entries and
 * runs one more model request, which is how a canonical `stop` hook keeps the
 * agent going. Like Claude Code's `Stop`, only exit code 2 asks for that; any
 * other failure (including a command that could not be run) never continues
 * the agent, since the safe side of a stop hook is to let the agent stop rather
 * than to pay for an extra model request; it is rethrown after every stop
 * command has run, so Pi reports it as an extension error. The feedback of all
 * commands exiting with 2 is combined into one request. Pi warns
 * that an unconditional continuation loops, so the generated extension
 * continues at most once per settled run and resets that guard on
 * `agent_settled`, which Pi fires exactly once when the run is final.
 *
 * @see https://github.com/earendil-works/pi/blob/v0.87.1/packages/coding-agent/src/core/extensions/types.ts
 */
const PI_SETTLE_BLOCKING_EVENT = "agent_before_settle";

/**
 * `session_stop` is oh-my-pi's stop surface (it has no `agent_before_settle`).
 * It fires when a main-session run is about to settle (never for subagents,
 * nor for a run the user aborted), and a handler returning
 * `{ continue: true, additionalContext }` queues one more turn with that text
 * as hidden model-visible context. As on Pi, only a stop command exiting with
 * code 2 asks for that, the feedback of every such command is combined, and
 * any other failure is rethrown for oh-my-pi to report. The generated handler
 * continues only when `event.stop_hook_active` is false, which oh-my-pi sets
 * after a continuation and clears once a stop pass lets the run settle, so the
 * agent is continued at most once per stop (the flag is shared by every
 * extension, so another extension's continuation also suppresses ours);
 * oh-my-pi additionally caps these
 * advisory continuations at 8 in a row. A run that ended on a provider error
 * (`stopReason: "error"`) is not continued, matching Pi's `completed`-only
 * gate. The advisory form is used rather than `{ decision: "block", reason }`,
 * which oh-my-pi keeps enforcing without that cap. oh-my-pi gives
 * `session_stop` handlers the 30-second extension handler budget: stop
 * commands running longer time the handler out, the run settles without a
 * continuation, and the command is not killed.
 *
 * @see https://github.com/can1357/oh-my-pi/blob/fa5ff4a3a977a28b93d025f4cf50f046e019f18c/docs/extensions.md
 * @see https://github.com/can1357/oh-my-pi/blob/fa5ff4a3a977a28b93d025f4cf50f046e019f18c/packages/coding-agent/src/session/agent-session.ts
 */
const OMP_SESSION_STOP_BLOCKING_EVENT = "session_stop";

/**
 * What differs between the extension APIs of Pi and its fork oh-my-pi
 * (`omp`). Both load a default-export factory and share the event names this
 * generator emits, but they publish their types from different packages and
 * oh-my-pi's `input` gate answers `{ handled?: boolean }` rather than Pi's
 * `{ action: "continue" | "handled" }`.
 *
 * @see https://github.com/can1357/oh-my-pi/blob/40e9368ef0458fd9073329cdff4174895f91bc6b/packages/coding-agent/src/extensibility/extensions/types.ts
 */
type PiExtensionDialect = {
  /** Tool-scoped override block in `hooks.json` merged over the shared hooks. */
  overrideKey: "pi" | "omp" | "gajaecode";
  /** The host's display name, used in payload text such as a notification message. */
  hostName: string;
  /** Package the generated module imports `ExtensionAPI` and friends from. */
  typesPackage: string;
  /** Statement that lets a prompt through the `input` gate. */
  promptPassLine: string;
  /** Statement that cancels a prompt at the `input` gate. */
  promptCancelLine: string;
  /** Built-in tool names mapped to the canonical Claude Code names. */
  toolNames: Readonly<Record<string, string>>;
  /**
   * The keys the edit tool's input holds its old and new text under. Pi spells
   * them `oldText` / `newText` inside `edits`; oh-my-pi's replace mode already
   * uses Claude Code's `old_string` / `new_string`, which are then kept.
   */
  editTextKeys: { old: string; new: string };
  /** Body of `absoluteToolPath`, mirroring how the host resolves a tool `path`. */
  pathResolverLines: readonly string[];
  /** Whether `pathResolverLines` call `win32Path`, so `node:path`'s `win32` is imported. */
  usesWin32Path: boolean;
  /**
   * Whether the host has patch edit modes taking `{ input, path? }` (oh-my-pi's
   * and Gajae-Code's patch modes such as `apply_patch`), whose target files are inside
   * the patch.
   */
  hasPatchEditInput: boolean;
  /**
   * Host events a canonical event's handlers also subscribe to, beyond the one
   * its event map names (for example oh-my-pi's `session_clear` for
   * `sessionStart`).
   */
  extraEventNames: Readonly<Record<string, readonly string[]>>;
};

/**
 * Pi's `resolveToCwd` (`core/tools/path-utils.ts`), which calls
 * `resolvePath(path, cwd, { normalizeUnicodeSpaces: true, stripAtPrefix: true })`
 * from `utils/paths.ts`: Unicode spaces become plain spaces, a leading `@` is
 * dropped, on Windows Git Bash / WSL drive paths are converted, `~` is
 * expanded, a `file://` URL is converted, and the result is resolved against
 * cwd. Pi has no URL passthrough, so any other `scheme://` text is a relative
 * path too.
 *
 * @see https://github.com/earendil-works/pi/blob/v1.6.0/packages/coding-agent/src/utils/paths.ts
 */
// cspell:ignore cygdrive
const PI_PATH_RESOLVER_LINES = [
  "function absoluteToolPath(path: unknown, cwd: string): unknown {",
  '  if (typeof path !== "string") return path;',
  '  let normalized = path.replace(/[\\u00A0\\u2000-\\u200A\\u202F\\u205F\\u3000]/g, " ");',
  '  if (normalized.startsWith("@")) normalized = normalized.slice(1);',
  '  if (process.platform === "win32" && normalized.startsWith("/") && !normalized.startsWith("//") && !normalized.includes("\\\\")) {',
  "    const drive = normalized.match(/^\\/(?:mnt\\/|cygdrive\\/)?([a-z])(?:\\/(.*))?$/i);",
  '    if (drive?.[1]) normalized = `${drive[1].toUpperCase()}:\\\\${drive[2]?.replaceAll("/", "\\\\") ?? ""}`;',
  "  }",
  '  if (normalized === "~") normalized = homedir();',
  '  else if (normalized.startsWith("~/") || (process.platform === "win32" && normalized.startsWith("~\\\\"))) {',
  "    normalized = joinPath(homedir(), normalized.slice(2));",
  "  } else if (/^file:\\/\\//.test(normalized)) {",
  "    try {",
  "      normalized = fileURLToPath(normalized);",
  "    } catch {",
  "      return path;",
  "    }",
  "  }",
  "  return resolvePath(cwd, normalized);",
  "}",
];

/**
 * The internal URL schemes oh-my-pi's `InternalUrlRouter` registers itself
 * (`internal-urls/router.ts`). A `path` naming one is routed to its protocol
 * handler instead of the filesystem, so it is left as written. A host
 * embedding oh-my-pi can register more, which this list cannot know about.
 *
 * @see https://github.com/can1357/oh-my-pi/blob/76b7d843d59bc83cc40cd5decadc89dc808a14e6/packages/coding-agent/src/internal-urls/router.ts
 */
const OMP_INTERNAL_URL_SCHEMES = [
  "skill",
  "rule",
  "memory",
  "out",
  "agent",
  "history",
  "local",
  "proc",
  "cfg",
  "ssh",
  "security",
  "vault",
  "issue",
  "pr",
  "mr",
  "mcp",
  "omp",
  "help",
  "attachment",
  "conflict",
];

/**
 * `expandTilde` of oh-my-pi's `@oh-my-pi/pi-utils`, shared by oh-my-pi and
 * Gajae-Code: `~` is the home directory, `~/…` and `~\…` are joined onto it,
 * and any other `~name` is joined onto it as `name` (not another user's home).
 *
 * @see https://github.com/can1357/oh-my-pi/blob/21f977076f84f8d78626db2d7864a8fcdac7966c/packages/utils/src/path.ts
 */
const EXPAND_TILDE_LINES = [
  '  if (normalized === "~") normalized = homedir();',
  String.raw`  else if (normalized.startsWith("~/") || normalized.startsWith("~\\")) normalized = homedir() + normalized.slice(1);`,
  '  else if (normalized.startsWith("~")) normalized = joinPath(homedir(), normalized.slice(1));',
];

/**
 * oh-my-pi's `resolveToCwd` (`tools/path-utils.ts`): `expandPath` strips a
 * stray leading `:` before a path shape, strips a leading `@` only before an
 * absolute path, `~` or an internal URL, turns Unicode spaces into plain
 * spaces, converts a `file://` URL, strips a Win32 extended-length prefix
 * (`\\?\`, `\\??\`, `//?/`, with or without `UNC`) on Windows and expands `~`;
 * `normalizeWindowsDriveAliasPath` then maps an MSYS / WSL mount path
 * (`/c/...`, `/mnt/c/...`) to its drive path (`C:\...`) on Windows, and a
 * Windows drive path to its `/mnt/<drive>` mount under WSL. An internal URL is
 * not a filesystem path, a bare root (`/`) is the workspace root, and anything
 * else is resolved against cwd.
 *
 * @see https://github.com/can1357/oh-my-pi/blob/21f977076f84f8d78626db2d7864a8fcdac7966c/packages/coding-agent/src/tools/path-utils.ts
 * @see https://github.com/can1357/oh-my-pi/blob/21f977076f84f8d78626db2d7864a8fcdac7966c/packages/utils/src/path.ts
 * @see https://github.com/can1357/oh-my-pi/blob/21f977076f84f8d78626db2d7864a8fcdac7966c/packages/utils/src/env.ts
 */
const OMP_PATH_RESOLVER_LINES = [
  `const INTERNAL_URL_SCHEME = /^(?:${OMP_INTERNAL_URL_SCHEMES.join("|")}):\\/\\/?/i;`,
  "",
  "function stripExtendedLengthPrefix(path: string): string {",
  '  if (process.platform !== "win32") return path;',
  String.raw`  const unc = /^\\\\[?][?]?\\UNC[\\/]([^\\/]+)[\\/](.+)$/i.exec(path);`,
  String.raw`  if (unc) return "\\\\" + unc[1] + "\\" + unc[2];`,
  String.raw`  const drive = /^\\\\[?][?]?\\([A-Za-z]:[\\/].*)$/.exec(path);`,
  "  if (drive) return drive[1] ?? path;",
  String.raw`  const forwardUnc = /^\/\/[?]\/UNC\/([^/]+)\/(.+)$/i.exec(path);`,
  '  if (forwardUnc) return "//" + forwardUnc[1] + "/" + forwardUnc[2];',
  String.raw`  const forwardDrive = /^\/\/[?]\/([A-Za-z]:\/.*)$/.exec(path);`,
  "  return forwardDrive?.[1] ?? path;",
  "}",
  "",
  "function reconcileDriveAlias(path: string): string {",
  '  if (process.platform === "win32") {',
  '    if (!path.startsWith("/")) return path;',
  '    const parts = path.split("/");',
  "    let tailStart = 2;",
  '    let drive = /^[A-Za-z]$/.test(parts[1] ?? "") ? parts[1] : undefined;',
  '    if (!drive && parts[1]?.toLowerCase() === "mnt" && /^[A-Za-z]$/.test(parts[2] ?? "")) {',
  "      drive = parts[2];",
  "      tailStart = 3;",
  "    }",
  "    if (!drive) return path;",
  String.raw`    return drive.toUpperCase() + ":\\" + parts.slice(tailStart).filter(Boolean).join("\\");`,
  "  }",
  '  if (process.platform === "linux" && (process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP)) {',
  String.raw`    const match = /^([A-Za-z]):[\\/](.*)$/.exec(win32Path.normalize(path.trim()));`,
  "    if (match) {",
  String.raw`      const segments = (match[2] ?? "").split("\\").filter(Boolean);`,
  '      return ["", "mnt", (match[1] ?? "").toLowerCase(), ...segments].join("/");',
  "    }",
  "  }",
  "  return path;",
  "}",
  "",
  "function absoluteToolPath(path: unknown, cwd: string): unknown {",
  '  if (typeof path !== "string") return path;',
  "  let normalized = /^:(?=[/\\\\~]|\\.\\.?[/\\\\]|[A-Za-z]:)/.test(path) ? path.slice(1) : path;",
  '  if (normalized.startsWith("@")) {',
  "    const rest = normalized.slice(1);",
  '    if (rest.startsWith("/") || rest === "~" || rest.startsWith("~/") || win32Path.isAbsolute(rest) || INTERNAL_URL_SCHEME.test(rest)) {',
  "      normalized = rest;",
  "    }",
  "  }",
  '  normalized = normalized.replace(/[\\u00A0\\u2000-\\u200A\\u202F\\u205F\\u3000]/g, " ");',
  '  if (normalized.toLowerCase().startsWith("file://")) {',
  "    try {",
  "      normalized = fileURLToPath(normalized);",
  "    } catch {",
  "      // oh-my-pi keeps an unconvertible `file://` text as written.",
  "    }",
  "  }",
  "  normalized = stripExtendedLengthPrefix(normalized);",
  ...EXPAND_TILDE_LINES,
  "  normalized = reconcileDriveAlias(normalized);",
  "  if (INTERNAL_URL_SCHEME.test(normalized)) return normalized;",
  "  if (/^\\/+$/.test(normalized)) return resolvePath(cwd);",
  "  return resolvePath(cwd, normalized);",
  "}",
];

/**
 * Gajae-Code's `resolveToCwd` (`tools/path-utils.ts`): `local:/x` becomes
 * `local://x`, a leading `@` is stripped only before an absolute path, `~`,
 * a Windows absolute path or one of the `agent://`, `artifact://`, `rule://`
 * and `local:` shorthands, Unicode spaces become plain spaces, a `file://`
 * URL is converted and `~` is expanded. A top-level internal URL (`agent://`,
 * `artifact://`, `rule://`, `local://`) is not a filesystem path (the tool
 * routes or rejects it), a bare root (`/`) is the workspace root, and anything
 * else is resolved against cwd.
 *
 * @see https://github.com/Yeachan-Heo/gajae-code/blob/main/packages/coding-agent/src/tools/path-utils.ts
 */
const GAJAECODE_PATH_RESOLVER_LINES = [
  'const INTERNAL_URL_PREFIXES = ["agent://", "artifact://", "rule://", "local://"];',
  "",
  "function absoluteToolPath(path: unknown, cwd: string): unknown {",
  '  if (typeof path !== "string") return path;',
  '  let normalized = path.replace(/^(local:)\\/(?!\\/)/, "$1//");',
  '  if (normalized.startsWith("@")) {',
  "    const rest = normalized.slice(1);",
  "    if (",
  '      rest.startsWith("/") ||',
  '      rest === "~" ||',
  '      rest.startsWith("~/") ||',
  "      win32Path.isAbsolute(rest) ||",
  '      ["agent://", "artifact://", "rule://", "local:"].some((prefix) => rest.startsWith(prefix))',
  "    ) {",
  "      normalized = rest;",
  "    }",
  "  }",
  '  normalized = normalized.replace(/[\\u00A0\\u2000-\\u200A\\u202F\\u205F\\u3000]/g, " ");',
  '  if (normalized.toLowerCase().startsWith("file://")) {',
  "    try {",
  "      normalized = fileURLToPath(normalized);",
  "    } catch {",
  "      // Gajae-Code keeps an unconvertible `file://` text as written.",
  "    }",
  "  }",
  ...EXPAND_TILDE_LINES,
  '  normalized = normalized.replace(/^(local:)\\/(?!\\/)/, "$1//");',
  "  if (INTERNAL_URL_PREFIXES.some((prefix) => normalized.startsWith(prefix))) return normalized;",
  "  if (/^\\/+$/.test(normalized)) return resolvePath(cwd);",
  "  return resolvePath(cwd, normalized);",
  "}",
];

/**
 * Tool names both Pi and oh-my-pi share with a canonical counterpart. Pi's
 * `powershell` tool is deliberately left out: Rulesync has no canonical name
 * for it, so it keeps its own.
 */
const SHARED_CANONICAL_TOOL_NAMES = {
  bash: "Bash",
  read: "Read",
  write: "Write",
  edit: "Edit",
  grep: "Grep",
} as const;

const PI_EXTENSION_DIALECT: PiExtensionDialect = {
  overrideKey: "pi",
  hostName: "Pi",
  typesPackage: "@earendil-works/pi-coding-agent",
  promptPassLine: 'return { action: "continue" };',
  promptCancelLine: 'return { action: "handled" };',
  // Pi's `find` takes a glob `pattern`, like Claude Code's `Glob`.
  toolNames: { ...SHARED_CANONICAL_TOOL_NAMES, find: "Glob" },
  editTextKeys: { old: "oldText", new: "newText" },
  pathResolverLines: PI_PATH_RESOLVER_LINES,
  usesWin32Path: false,
  hasPatchEditInput: false,
  extraEventNames: {},
};

/**
 * oh-my-pi's `emitInput` stops at the first result with `handled` set and
 * treats any other result without `text` / `images` as a pass.
 *
 * @see https://github.com/can1357/oh-my-pi/blob/40e9368ef0458fd9073329cdff4174895f91bc6b/packages/coding-agent/src/extensibility/extensions/runner.ts
 */
export const OMP_EXTENSION_DIALECT: PiExtensionDialect = {
  overrideKey: "omp",
  hostName: "oh-my-pi",
  typesPackage: "@oh-my-pi/pi-coding-agent",
  promptPassLine: "return {};",
  promptCancelLine: "return { handled: true };",
  // oh-my-pi's glob tool is `glob`; its `find` is a different (search) tool,
  // so it is not mapped.
  toolNames: { ...SHARED_CANONICAL_TOOL_NAMES, glob: "Glob" },
  // `edit.mode: "replace"` takes `{ path, old_string, new_string, replace_all? }`
  // (and an internal batch form with those keys inside `edits`). The patch
  // modes (the default among them) take a single `input` string holding the
  // patch, which is passed through as is.
  // https://github.com/can1357/oh-my-pi/blob/main/packages/coding-agent/src/edit/schemas.ts
  editTextKeys: { old: "old_string", new: "new_string" },
  pathResolverLines: OMP_PATH_RESOLVER_LINES,
  usesWin32Path: true,
  hasPatchEditInput: true,
  // Canonical SessionStart also fires after a context clear. oh-my-pi keeps
  // the session id on `/clear` and emits `session_clear` (v18.20.1+) rather
  // than `session_start`; its handlers are awaited and cannot cancel the reset.
  // https://github.com/can1357/oh-my-pi/blob/ce36c879d72b5a9ddf7d0b8dd10bb8e1bc62c4a4/docs/extensions.md
  extraEventNames: { sessionStart: ["session_clear"] },
};

/**
 * Gajae-Code, a descendant of oh-my-pi, answers the `input` gate the way
 * oh-my-pi does (`{ handled: true }` cancels, anything else without `text`
 * passes). Its built-in grep tool is named `search` (`{ pattern, paths }`) and
 * its glob tool `find` (`{ paths }` of globs), and its replace-mode edit takes
 * `{ path, edits: [{ old_text, new_text, all? }] }`.
 *
 * @see https://github.com/Yeachan-Heo/gajae-code/blob/main/packages/coding-agent/src/extensibility/extensions/runner.ts
 * @see https://github.com/Yeachan-Heo/gajae-code/blob/main/packages/coding-agent/src/edit/modes/replace.ts
 */
export const GAJAECODE_EXTENSION_DIALECT: PiExtensionDialect = {
  overrideKey: "gajaecode",
  hostName: "Gajae-Code",
  typesPackage: "@gajae-code/coding-agent",
  promptPassLine: "return {};",
  promptCancelLine: "return { handled: true };",
  toolNames: {
    bash: "Bash",
    read: "Read",
    write: "Write",
    edit: "Edit",
    search: "Grep",
    find: "Glob",
  },
  editTextKeys: { old: "old_text", new: "new_text" },
  pathResolverLines: GAJAECODE_PATH_RESOLVER_LINES,
  usesWin32Path: true,
  hasPatchEditInput: true,
  // Canonical SessionStart also fires after a context clear. Gajae-Code keeps
  // the session id on a clear and emits `session_context_clear` (v0.22.4+)
  // rather than `session_start`, once the clear has taken effect; it is not
  // cancellable, and the runner contains handler failures and slow handlers.
  // Older hosts never emit it, so the extra subscription is harmless there.
  // https://github.com/Yeachan-Heo/gajae-code/blob/v0.22.5/docs/session-operations-export-share-fork-resume.md
  // https://github.com/Yeachan-Heo/gajae-code/blob/v0.22.5/packages/coding-agent/src/extensibility/extensions/types.ts
  extraEventNames: { sessionStart: ["session_context_clear"] },
};

/**
 * How a generated handler reacts to a hook command that exits non-zero. The
 * `settle` gate reacts to exit code 2 only; see `PI_SETTLE_BLOCKING_EVENT`.
 */
type BlockingMode = "none" | "tool" | "prompt" | "settle" | "sessionStop";

const PI_BLOCKING_MODE_BY_EVENT: Record<string, BlockingMode> = {
  [PI_BLOCKING_EVENT]: "tool",
  [PI_PROMPT_BLOCKING_EVENT]: "prompt",
  [PI_SETTLE_BLOCKING_EVENT]: "settle",
  [OMP_SESSION_STOP_BLOCKING_EVENT]: "sessionStop",
};

/**
 * The body emitted inside a blocking handler's `catch`, per gate. `tool_call`
 * carries the reason in its own return contract; `input` has no reason field,
 * so the reason is reported through the context before the prompt is
 * cancelled.
 */
function failureLinesByMode(dialect: PiExtensionDialect): Record<BlockingMode, readonly string[]> {
  return {
    none: [],
    // `terminate` is deliberately left unset: a denied tool call should hand
    // control back to the model (as Claude Code's `PreToolUse` deny does)
    // rather than end the agent turn.
    tool: ["return { block: true, reason: toBlockReason(error) };"],
    prompt: ["reportPromptGateFailure(ctx, toBlockReason(error));", dialect.promptCancelLine],
    // Feedback is only collected here; the handler decides after every stop
    // command has run (see `buildSubscriptionLines`).
    settle: ["stopHookFailures.push(error);"],
    sessionStop: ["stopHookFailures.push(error);"],
  };
}

/**
 * Canonical events whose command receives Claude Code's JSON input for the
 * event on stdin, mapped to its `hook_event_name`; every other command gets an
 * empty stdin, as in the OpenCode-style plugin (`STDIN_PAYLOADS` in
 * `opencode-style-generator.ts`). All three ride on Pi's tool events, whose
 * `event.toolName`, `event.toolCallId` and `event.input` the payload is built
 * from. A payload is serialized lazily, once per invocation, by the first
 * handler that runs.
 *
 * @see https://github.com/earendil-works/pi/blob/v1.6.0/packages/coding-agent/docs/extensions.md#tool_call
 * @see https://code.claude.com/docs/en/hooks
 */
const STDIN_PAYLOAD_EVENTS: Record<string, string> = {
  preToolUse: "PreToolUse",
  postToolUse: "PostToolUse",
  postToolUseFailure: "PostToolUseFailure",
};

/**
 * The fields each payload adds to the tool call's own (`session_id`, `cwd`,
 * `hook_event_name`, `tool_name`, `tool_input`, `tool_use_id`), as TypeScript
 * object entries evaluated against the `tool_result` event.
 */
const STDIN_PAYLOAD_EXTRA_FIELDS: Record<string, string> = {
  PreToolUse: "",
  PostToolUse: "tool_response: { content: event.content, details: event.details }",
  PostToolUseFailure: "error: toolResultText(event.content)",
};

/**
 * The fields the payloads of `OBSERVED_HOST_EVENTS` add to `session_id`,
 * `cwd` and `hook_event_name`, as TypeScript object entries evaluated against
 * the host event. oh-my-pi's `tool_approval_requested` carries no tool
 * arguments, so `PermissionRequest` has no `tool_input`, and
 * `before_subagent_spawn` carries no child id, so `SubagentStart` has no
 * `agent_id`.
 */
function observedPayloadFields(payload: string, dialect: PiExtensionDialect): string {
  switch (payload) {
    case "SubagentStart":
      return "agent_type: event.agent";
    case "PermissionRequest":
      return "tool_name: claudeToolName(event.toolName), tool_use_id: event.toolCallId";
    case "Notification": {
      // Embedded in a template literal, so backticks and `${` are escaped.
      const host = JSON.stringify(dialect.hostName).slice(1, -1).replace(/[`$]/g, "\\$&");
      return `notification_type: "permission_prompt", message: \`${host} needs your permission to use \${claudeToolName(event.toolName)}\``;
    }
    default:
      return "";
  }
}

/**
 * Builds the payload of an `OBSERVED_HOST_EVENTS` handler. Emitted only when
 * one is present, so the output for the tool events alone stays unchanged.
 */
const HOOK_INPUT_HELPER_LINES = [
  "function hookInput(",
  "  hookEventName: string,",
  "  ctx: ExtensionContext | undefined,",
  "  fields: Record<string, unknown>,",
  "): string {",
  "  return JSON.stringify({",
  "    session_id: ctx?.sessionManager?.getSessionId?.(),",
  "    cwd: ctx?.cwd ?? process.cwd(),",
  "    hook_event_name: hookEventName,",
  "    ...fields,",
  "  });",
  "}",
  "",
];

/**
 * Body lines of `claudeToolInput` for hosts with patch edit modes. A patch-mode
 * edit (`{ input, path? }`) names its files inside the patch, so it is passed
 * through without a `file_path` that would cover only one of them. Only an
 * `edit` call shaped like one (an `input` string and no replace-mode `edits`,
 * `old_string` or `new_string`) qualifies, so an extra `input` argument cannot
 * keep a `read` / `write` / replace-mode call from getting its resolved
 * `file_path`, and a `file_path` / `old_string` / `new_string` the model added
 * is dropped from the passed-through input.
 */
const PATCH_EDIT_PASS_THROUGH_LINES = [
  "  if (",
  '    toolName === "edit" &&',
  '    typeof (input as Record<string, unknown>).input === "string" &&',
  "    !Array.isArray((input as Record<string, unknown>).edits) &&",
  "    (input as Record<string, unknown>).old_string === undefined &&",
  "    (input as Record<string, unknown>).new_string === undefined",
  "  ) {",
  "    const { file_path: _filePath, old_string: _old, new_string: _new, ...patchInput } = input as Record<string, unknown>;",
  "    return patchInput;",
  "  }",
];

/**
 * Helpers emitted when a handler receives a stdin payload or tests a matcher.
 *
 * `claudeToolName` maps the dialect's built-in tool names to the canonical
 * Claude Code names Rulesync uses elsewhere (`bash` → `Bash`, ...). MCP tools
 * are already named `mcp__<server>__<tool>` by Pi, and other tools keep their
 * own name.
 *
 * `claudeToolInput` passes the tool's arguments through, except for the file
 * tools: `path` becomes Claude Code's absolute `file_path`, resolved against
 * the session cwd the way Pi's `resolveToCwd` does, and on Pi each `edits`
 * entry's `oldText` / `newText` becomes `old_string` / `new_string` (oh-my-pi
 * already uses those, see `editTextKeys`). When the call has no top-level
 * `old_string` / `new_string`, every edit's text is joined into them, as
 * Claude Code's `Edit` input carries, so a guard reading those sees every
 * change. The mapped keys are written last and any same-named key the model
 * added is dropped, so an extra argument (Pi's schemas allow them) cannot make
 * a guard check a different file or text than the one the tool acts on.
 * A patch-mode edit (oh-my-pi's and Gajae-Code's `{ input, path? }`) is passed
 * through without a `file_path`; see `PATCH_EDIT_PASS_THROUGH_LINES`.
 */
function buildToolPayloadHelperLines(
  dialect: PiExtensionDialect,
  includeHookInput: boolean,
): string[] {
  return [
    `const CLAUDE_TOOL_NAMES: Record<string, string> = ${JSON.stringify(dialect.toolNames)};`,
    "",
    "function claudeToolName(toolName: string): string {",
    "  return Object.hasOwn(CLAUDE_TOOL_NAMES, toolName) ? (CLAUDE_TOOL_NAMES[toolName] ?? toolName) : toolName;",
    "}",
    "",
    "function matchesTool(matcher: RegExp, toolName: string): boolean {",
    "  return matcher.test(toolName) || matcher.test(claudeToolName(toolName));",
    "}",
    "",
    ...dialect.pathResolverLines,
    "",
    `const EDIT_TEXT_KEYS = ${JSON.stringify(dialect.editTextKeys)};`,
    'const CLAUDE_EDIT_TEXT_KEYS = EDIT_TEXT_KEYS.old === "old_string";',
    "",
    "function claudeEditEntry(edit: unknown): unknown {",
    '  if (CLAUDE_EDIT_TEXT_KEYS || !edit || typeof edit !== "object") return edit;',
    "  const {",
    "    [EDIT_TEXT_KEYS.old]: oldText,",
    "    [EDIT_TEXT_KEYS.new]: newText,",
    "    old_string: _old,",
    "    new_string: _new,",
    "    ...others",
    "  } = edit as Record<string, unknown>;",
    "  return { ...others, old_string: oldText, new_string: newText };",
    "}",
    "",
    "function joinedEditText(edits: unknown[], key: string): string | undefined {",
    "  const texts = edits",
    "    .map((edit: unknown) => (edit as Record<string, unknown> | null)?.[key])",
    '    .filter((text): text is string => typeof text === "string");',
    '  return texts.length > 0 ? texts.join("\\n") : undefined;',
    "}",
    "",
    "function claudeToolInput(toolName: string, input: unknown, cwd: string): unknown {",
    '  if (!["read", "write", "edit"].includes(toolName)) return input;',
    '  if (!input || typeof input !== "object" || Array.isArray(input)) return input;',
    ...(dialect.hasPatchEditInput ? PATCH_EDIT_PASS_THROUGH_LINES : []),
    "  const { path, file_path: _filePath, ...rest } = input as Record<string, unknown>;",
    "  if (!CLAUDE_EDIT_TEXT_KEYS) {",
    "    delete rest.old_string;",
    "    delete rest.new_string;",
    "  }",
    "  // The raw `path` stays, so a guard can check what the model wrote too.",
    "  const claudeInput: Record<string, unknown> = { ...rest, path, file_path: absoluteToolPath(path, cwd) };",
    "  if (!Array.isArray(rest.edits)) return claudeInput;",
    "  const edits = rest.edits.map(claudeEditEntry);",
    "  return {",
    "    ...claudeInput,",
    "    edits,",
    '    old_string: claudeInput.old_string ?? joinedEditText(edits, "old_string"),',
    '    new_string: claudeInput.new_string ?? joinedEditText(edits, "new_string"),',
    "  };",
    "}",
    "",
    "function toolResultText(content: unknown): string {",
    '  if (!Array.isArray(content)) return "";',
    "  return content",
    "    .map((block: unknown) => {",
    "      const part = block as { type?: unknown; text?: unknown } | null;",
    '      return part?.type === "text" && typeof part.text === "string" ? part.text : "";',
    "    })",
    "    .filter(Boolean)",
    '    .join("\\n");',
    "}",
    "",
    ...(includeHookInput ? HOOK_INPUT_HELPER_LINES : []),
    "type ToolHookEvent = { toolName: string; toolCallId?: string; input?: unknown };",
    "",
    "function toolHookInput(",
    "  hookEventName: string,",
    "  event: ToolHookEvent,",
    "  ctx: ExtensionContext | undefined,",
    "  extra: Record<string, unknown> = {},",
    "): string {",
    "  const cwd = ctx?.cwd ?? process.cwd();",
    "  return JSON.stringify({",
    "    session_id: ctx?.sessionManager?.getSessionId?.(),",
    "    cwd,",
    "    hook_event_name: hookEventName,",
    "    tool_name: claudeToolName(event.toolName),",
    "    tool_input: claudeToolInput(event.toolName, event.input, cwd),",
    "    tool_use_id: event.toolCallId,",
    "    ...extra,",
    "  });",
    "}",
  ];
}

/**
 * Helpers emitted alongside `tool_call` handlers. A command that exits 0 may
 * still decide the call the way Claude Code reads a `PreToolUse` hook's JSON
 * stdout: `hookSpecificOutput.permissionDecision` `"deny"` or `"ask"` (with
 * `permissionDecisionReason`) or, when no `permissionDecision` is given, the
 * deprecated top-level `decision: "block"` (with `reason`). Output that is not
 * such JSON allows the call, so hooks that print plain text keep working. The
 * deny side is the OpenCode-style plugin's `__rulesyncEnforcePreToolUseResult`
 * contract, plus the deprecated form Claude Code still honors.
 *
 * Pi has no permission prompt of its own, so `"ask"` is put to the user with
 * `ctx.ui.confirm` when a UI is attached, and denies the call when none is (print
 * and JSON modes) or the dialog fails: a hook asking for a human must not pass
 * silently.
 */
const TOOL_DECISION_HELPER_LINES = [
  'type ToolHookDecision = { kind: "deny" | "ask"; reason: string };',
  "",
  "function toolHookDecision(stdout: string): ToolHookDecision | undefined {",
  "  let parsed: unknown;",
  "  try {",
  "    parsed = JSON.parse(stdout);",
  "  } catch {",
  "    return undefined;",
  "  }",
  '  if (!parsed || typeof parsed !== "object") return undefined;',
  "  const output = parsed as { decision?: unknown; reason?: unknown; hookSpecificOutput?: unknown };",
  "  const specific = output.hookSpecificOutput as",
  "    | { permissionDecision?: unknown; permissionDecisionReason?: unknown }",
  "    | null",
  "    | undefined;",
  '  const hasDecision = typeof specific === "object" && specific !== null && specific.permissionDecision !== undefined;',
  '  const decision = hasDecision ? specific?.permissionDecision : output.decision === "block" ? "deny" : undefined;',
  '  if (decision !== "deny" && decision !== "ask") return undefined;',
  "  const reason = hasDecision ? specific?.permissionDecisionReason : output.reason;",
  "  return {",
  "    kind: decision,",
  "    reason:",
  '      (typeof reason === "string" && sanitizeBlockReason(reason)) ||',
  '      (decision === "ask" ? "A preToolUse hook asked for confirmation." : "Blocked by a preToolUse hook."),',
  "  };",
  "}",
  "",
  "async function allowsToolCall(",
  "  decision: ToolHookDecision,",
  "  ctx: ExtensionContext | undefined,",
  "): Promise<boolean> {",
  '  if (decision.kind !== "ask" || !ctx?.hasUI) return false;',
  "  try {",
  '    return await ctx.ui.confirm("Allow this tool call?", decision.reason);',
  "  } catch {",
  "    return false;",
  "  }",
  "}",
];

/**
 * Runs a hook command through the platform shell with `input` as its stdin
 * (empty when the event has no payload, so a command that reads stdin never
 * waits on Pi's own), bounded by the hook's `timeout` in seconds (Claude
 * Code's default of 600 when unset, as in the OpenCode-style plugin). A stdin
 * the command never reads is not an error.
 *
 * The command runs in its own process group (except on Windows), so a command
 * past its timeout is killed together with everything it started, and the
 * call rejects with a `HookTimeoutError` right away rather than waiting for a
 * descendant still holding its output open. Like `promisify(exec)`, which
 * earlier versions used, a non-zero exit rejects with an error carrying
 * `code`, `stdout` and `stderr`, and more than 1 MiB on either stream rejects
 * and kills the command.
 *
 * A detached group does not get the terminal's Ctrl+C, so the extension
 * kills every command still running on `session_shutdown`, after the other
 * handlers (including a `sessionEnd` hook's) have run: Pi awaits them in
 * registration order. A Pi process killed outright never fires it, and since
 * the timeout timer lives in that process too, its commands then keep running
 * with no deadline until they exit on their own.
 */
const RUN_HELPER_LINES = [
  "const MAX_HOOK_OUTPUT_LENGTH = 1024 * 1024;",
  "",
  "class HookTimeoutError extends Error {}",
  "",
  "// Kills of the commands still running, for `session_shutdown`.",
  "const runningHookCommands = new Set<() => void>();",
  "",
  "function run(",
  "  command: string,",
  '  { input = "", seconds }: { input?: string; seconds: number },',
  "): Promise<{ stdout: string; stderr: string }> {",
  "  return new Promise((resolve, reject) => {",
  '    const detached = process.platform !== "win32";',
  "    const child = spawn(command, { shell: true, detached, windowsHide: true });",
  '    const output = { stdout: "", stderr: "" };',
  "    let settled = false;",
  "    const finish = (error?: Error) => {",
  "      if (settled) return;",
  "      settled = true;",
  "      clearTimeout(timer);",
  "      runningHookCommands.delete(killTree);",
  "      if (error) reject(error);",
  "      else resolve(output);",
  "    };",
  "    const killTree = () => {",
  "      try {",
  '        if (detached && child.pid !== undefined) process.kill(-child.pid, "SIGKILL");',
  '        else child.kill("SIGKILL");',
  "      } catch {",
  "        // Already gone.",
  "      }",
  "      child.stdout?.destroy();",
  "      child.stderr?.destroy();",
  "    };",
  "    runningHookCommands.add(killTree);",
  "    const timer = setTimeout(() => {",
  "      killTree();",
  "      finish(new HookTimeoutError(`Hook command timed out after ${seconds} seconds.`));",
  "    }, seconds * 1000);",
  '    for (const stream of ["stdout", "stderr"] as const) {',
  '      child[stream]?.setEncoding("utf8");',
  '      child[stream]?.on("data", (chunk: string) => {',
  "        output[stream] += chunk;",
  "        if (output[stream].length <= MAX_HOOK_OUTPUT_LENGTH) return;",
  "        killTree();",
  "        finish(new Error(`Hook command wrote more than 1 MiB to ${stream}.`));",
  "      });",
  "    }",
  '    child.on("error", (error) => finish(error));',
  '    child.on("close", (code, signal) => {',
  "      if (code === 0) return finish();",
  "      finish(",
  "        Object.assign(new Error(`Command failed: ${command}`), {",
  "          code,",
  "          signal,",
  "          stdout: output.stdout,",
  "          stderr: output.stderr,",
  "        }),",
  "      );",
  "    });",
  '    child.stdin?.on("error", () => {});',
  "    child.stdin?.end(input);",
  "  });",
  "}",
];

/**
 * Helper emitted alongside blocking handlers. `run` rejects on a
 * non-zero exit with an error carrying `stdout` / `stderr` / `code`, so the
 * reason is derived from the rejection rather than from a resolved exit code.
 * A command that could not be run at all (spawn failure, `maxBuffer` overflow)
 * also rejects, and is deliberately treated as a block: a gate that cannot run
 * must not silently pass. The `settle` gate is the exception (see
 * `PI_SETTLE_BLOCKING_EVENT`): such a failure is rethrown for Pi to report
 * instead of continuing the agent.
 *
 * The chosen text goes through `sanitizeBlockReason`, shared with the
 * OpenCode-style plugin (see `hook-block-reason.ts`): control and format
 * characters are stripped and the result is capped at 2000 characters.
 */
const BLOCK_REASON_HELPER_LINES = [
  ...buildBlockReasonSanitizerLines({ typed: true }),
  "",
  "function toBlockReason(error: unknown): string {",
  "  const result = error as { stdout?: unknown; stderr?: unknown; code?: unknown } | null;",
  '  const stderr = String(result?.stderr ?? "").trim();',
  '  const stdout = String(result?.stdout ?? "").trim();',
  "  const raw =",
  "    stderr ||",
  "    stdout ||",
  "    (result?.code !== undefined",
  "      ? `Hook command failed with exit code ${result.code}.`",
  "      : error instanceof Error",
  "        ? error.message",
  "        : String(error));",
  '  return sanitizeBlockReason(raw) || "Hook command failed.";',
  "}",
];

/**
 * Helper emitted alongside prompt-gate handlers. The cancel result (Pi's
 * `{ action: "handled" }`, oh-my-pi's `{ handled: true }`) has no reason field, so the reason reaches the user through `ctx.ui.notify` —
 * which is a no-op in print (`-p`) and JSON modes, and can itself throw when
 * the RPC channel is gone. Both cases fall back to stderr so a cancelled
 * prompt is never silent, and neither can stop the caller from cancelling it.
 */
const PROMPT_GATE_HELPER_LINES = [
  "function reportPromptGateFailure(ctx: ExtensionContext, reason: string): void {",
  "  try {",
  "    if (ctx.hasUI) {",
  '      ctx.ui.notify(reason, "error");',
  "      return;",
  "    }",
  "  } catch {",
  "    // The UI channel is best-effort; fall through to stderr.",
  "  }",
  "  console.error(reason);",
  "}",
];

/** Helper emitted alongside every stop gate (Pi's settle gate and oh-my-pi's `session_stop`). */
const STOP_HOOK_BLOCK_HELPER_LINES = [
  "function isStopHookBlock(error: unknown): boolean {",
  "  return (error as { code?: unknown } | null)?.code === 2;",
  "}",
];

/**
 * Helper emitted alongside the stop hook's settle gate. `event.entries` holds
 * the drafts earlier extensions proposed at this boundary, so they are kept and
 * the reason is appended after them as a displayed `custom_message`, which Pi
 * projects to a user message the model answers in the extra request.
 * `event.context.canContinue` is deliberately not consulted: at settlement the
 * last message is normally the assistant's, so it reads `false` until the
 * appended message is committed, and Pi re-validates the final context itself.
 */
const STOP_HOOK_HELPER_LINES = [
  "function continueAfterStopHook(",
  "  event: AgentBeforeSettleEvent,",
  "  reason: string,",
  "): AgentBeforeSettleEventResult {",
  "  return {",
  "    entries: [",
  "      ...event.entries,",
  "      {",
  '        type: "custom_message",',
  '        customType: "rulesync-stop-hook",',
  "        content: `Stop hook feedback:\\n${reason}`,",
  "        display: true,",
  "      },",
  "    ],",
  "    continue: true,",
  "  };",
  "}",
];

/**
 * Validate a hook matcher as a regular expression and return it as a JS
 * string-literal (JSON.stringify quoting) safe to embed in generated code.
 */
function matcherToEmbeddedLiteral(matcher: string): string {
  return JSON.stringify(sanitizeMatcherRegex(matcher));
}

type Handler = {
  command: string;
  matcher?: string;
  /** What the matcher is tested against; a matcher without one is not tested. */
  matcherSubject?: MatcherSubject;
  onlyOnError: boolean;
  /** Seconds before the command is killed. */
  timeout: number;
  /** Only `false` lets a timed-out `preToolUse` command allow the call. */
  failClosed: boolean | undefined;
  /** The `hook_event_name` of the stdin payload, when the event has one. */
  payload?: string;
  /** Whether the payload is built from the host event's own fields (`observedPayloadFields`). */
  observedPayload?: boolean;
};
type HandlerGroup = Record<string, Handler[]>;

function collectPiHandlers({
  effectiveHooks,
  eventMap,
  extraEventNames,
}: {
  effectiveHooks: HooksConfig["hooks"];
  eventMap: Record<string, string>;
  extraEventNames: Readonly<Record<string, readonly string[]>>;
}): HandlerGroup {
  const handlerGroups: HandlerGroup = {};
  for (const [canonicalEvent, definitions] of Object.entries(effectiveHooks)) {
    const piEvent = eventMap[canonicalEvent];
    if (!piEvent) continue;
    for (const event of [piEvent, ...(extraEventNames[canonicalEvent] ?? [])]) {
      addHandlers({ handlerGroups, canonicalEvent, piEvent: event, definitions });
    }
  }
  return handlerGroups;
}

function addHandlers({
  handlerGroups,
  canonicalEvent,
  piEvent,
  definitions,
}: {
  handlerGroups: HandlerGroup;
  canonicalEvent: string;
  piEvent: string;
  definitions: NonNullable<HooksConfig["hooks"][string]>;
}): void {
  const handlers: Handler[] = [];
  const isToolEvent = PI_TOOL_EVENTS.has(piEvent);
  const observed = OBSERVED_HOST_EVENTS[`${canonicalEvent}:${piEvent}`];
  for (const def of definitions) {
    if ((def.type ?? "command") !== "command") continue;
    if (!def.command) continue;
    handlers.push({
      command: def.command,
      matcher: def.matcher ? def.matcher : undefined,
      ...(isToolEvent ? { matcherSubject: "tool" as const } : {}),
      onlyOnError: PI_ERROR_GATED_CANONICAL_EVENTS.has(canonicalEvent),
      ...hookTimingOf(def),
      ...(isToolEvent && STDIN_PAYLOAD_EVENTS[canonicalEvent]
        ? { payload: STDIN_PAYLOAD_EVENTS[canonicalEvent] }
        : {}),
      ...(observed
        ? {
            matcherSubject: observed.matcherSubject,
            payload: observed.payload,
            observedPayload: true,
          }
        : {}),
    });
  }

  if (handlers.length > 0) {
    const existing = handlerGroups[piEvent];
    if (existing) {
      existing.push(...handlers);
    } else {
      handlerGroups[piEvent] = handlers;
    }
  }
}

/** The condition that tests a handler's matcher, when it has one to test. */
function matcherCondition(handler: Handler): string | undefined {
  if (!handler.matcher || !handler.matcherSubject) return undefined;
  const regex = `new RegExp(${matcherToEmbeddedLiteral(handler.matcher)})`;
  switch (handler.matcherSubject) {
    case "tool":
      return `matchesTool(${regex}, event.toolName)`;
    case "agent":
      return `${regex}.test(event.agent)`;
    case "permissionPrompt":
      return `${regex}.test("permission_prompt")`;
  }
}

/** Whether a handler's matcher test reads the host event. */
function matcherReadsEvent(handler: Handler): boolean {
  return (
    Boolean(handler.matcher) &&
    (handler.matcherSubject === "tool" || handler.matcherSubject === "agent")
  );
}

function buildCommandLines({
  handler,
  blocking,
  dialect,
}: {
  handler: Handler;
  blocking: BlockingMode;
  dialect: PiExtensionDialect;
}): string[] {
  const lines: string[] = [];
  const conditions: string[] = [];
  if (handler.onlyOnError) {
    conditions.push("event.isError");
  }
  const matcher = matcherCondition(handler);
  if (matcher) {
    conditions.push(matcher);
  }
  const gated = conditions.length > 0;
  const indent = gated ? "      " : "    ";
  const options = [
    ...(handler.payload ? [`input: ${payloadAccessorName(handler.payload)}()`] : []),
    `seconds: ${handler.timeout}`,
  ];
  const runCall = `run(${JSON.stringify(handler.command)}, { ${options.join(", ")} })`;
  if (gated) {
    lines.push(`    if (${conditions.join(" && ")}) {`);
  }

  const onFailure = failureLinesByMode(dialect)[blocking];
  if (blocking === "tool") {
    lines.push(`${indent}try {`);
    lines.push(`${indent}  const decision = toolHookDecision((await ${runCall}).stdout);`);
    lines.push(
      `${indent}  if (decision && !(await allowsToolCall(decision, ctx))) return { block: true, reason: decision.reason };`,
    );
    lines.push(`${indent}} catch (error) {`);
    if (handler.failClosed === false) {
      // The OpenCode-style plugin's `failClosed: false` contract: only a
      // timeout is let through, and it is logged.
      lines.push(`${indent}  if (error instanceof HookTimeoutError) {`);
      lines.push(`${indent}    console.error("[rulesync-hooks] preToolUse hook timed out");`);
      lines.push(`${indent}  } else {`);
      for (const line of onFailure) {
        lines.push(`${indent}    ${line}`);
      }
      lines.push(`${indent}  }`);
    } else {
      for (const line of onFailure) {
        lines.push(`${indent}  ${line}`);
      }
    }
    lines.push(`${indent}}`);
  } else if (onFailure.length > 0) {
    lines.push(`${indent}try {`);
    lines.push(`${indent}  await ${runCall};`);
    lines.push(`${indent}} catch (error) {`);
    for (const line of onFailure) {
      lines.push(`${indent}  ${line}`);
    }
    lines.push(`${indent}}`);
  } else {
    lines.push(`${indent}await ${runCall};`);
  }

  if (gated) {
    lines.push("    }");
  }
  return lines;
}

/** The per-invocation closure a handler calls for its serialized payload. */
function payloadAccessorName(hookEventName: string): string {
  return `${hookEventName.charAt(0).toLowerCase()}${hookEventName.slice(1)}Input`;
}

/** Lazily serialized payloads the handlers of one subscription use. */
function buildPayloadLines(handlers: Handler[], dialect: PiExtensionDialect): string[] {
  const payloads = new Map<string, boolean>();
  for (const h of handlers) {
    if (h.payload) payloads.set(h.payload, Boolean(h.observedPayload));
  }
  const lines: string[] = [];
  for (const [payload, observed] of payloads) {
    const accessor = payloadAccessorName(payload);
    let build: string;
    if (observed) {
      build = `hookInput(${JSON.stringify(payload)}, ctx, { ${observedPayloadFields(payload, dialect)} })`;
    } else {
      const extra = STDIN_PAYLOAD_EXTRA_FIELDS[payload] ?? "";
      const extraArgument = extra ? `, { ${extra} }` : "";
      build = `toolHookInput(${JSON.stringify(payload)}, event, ctx${extraArgument})`;
    }
    lines.push(`    let ${accessor}Cache: string | undefined;`);
    lines.push(`    const ${accessor} = () => (${accessor}Cache ??= ${build});`);
  }
  return lines;
}

/**
 * The handler's parameter list. `ctx` is the second handler argument, so the
 * prompt gate and the payload builders (which read the session id and cwd)
 * name both.
 */
function handlerParams({
  handlers,
  readsEvent,
  isPromptGate,
}: {
  handlers: Handler[];
  readsEvent: boolean;
  isPromptGate: boolean;
}): string {
  const usesPayload = handlers.some((h) => h.payload);
  if (isPromptGate || usesPayload) return "event, ctx";
  return readsEvent || handlers.some((h) => h.onlyOnError) ? "event" : "";
}

function buildSubscriptionLines(
  handlerGroups: HandlerGroup,
  dialect: PiExtensionDialect,
): string[] {
  const lines: string[] = [];
  for (const [piEvent, handlers] of Object.entries(handlerGroups)) {
    const blocking = PI_BLOCKING_MODE_BY_EVENT[piEvent] ?? "none";
    const isPromptGate = blocking === "prompt";
    const isSettleGate = blocking === "settle";
    const isSessionStopGate = blocking === "sessionStop";
    const collectsStopFailures = isSettleGate || isSessionStopGate;
    const gatesOnAssistant = PI_ASSISTANT_MESSAGE_EVENTS.has(piEvent);
    const params = handlerParams({
      handlers,
      readsEvent: handlers.some(matcherReadsEvent) || gatesOnAssistant || collectsStopFailures,
      isPromptGate,
    });
    lines.push(`  pi.on(${JSON.stringify(piEvent)}, async (${params}) => {`);
    if (gatesOnAssistant) {
      lines.push(`    if (event.message.role !== "assistant") return;`);
    }
    if (isPromptGate) {
      // The canonical event covers prompts the user submits; Pi also fires
      // `input` for messages another extension injects via `sendUserMessage`,
      // which a user's prompt gate should not cancel.
      lines.push(`    if (event.source === "extension") ${dialect.promptPassLine}`);
    }
    if (collectsStopFailures) {
      lines.push("    const stopHookFailures: unknown[] = [];");
    }
    lines.push(...buildPayloadLines(handlers, dialect));
    for (const handler of handlers) {
      lines.push(
        ...buildCommandLines({
          handler,
          blocking,
          dialect,
        }),
      );
    }
    if (isPromptGate) {
      lines.push(`    ${dialect.promptPassLine}`);
    }
    if (isSettleGate) {
      // Only a completed run is continued: an aborted one is the user stopping
      // the agent, and an errored one is a provider failure Claude Code's
      // `Stop` does not fire for either. A failure that does not continue the
      // agent is rethrown so Pi reports it, as it did for the notify-only
      // `agent_end` mapping; returning nothing keeps another extension's
      // `continue` decision.
      lines.push("    const blocks = stopHookFailures.filter(isStopHookBlock);");
      lines.push(
        '    if (blocks.length > 0 && !stopHookContinued && event.outcome === "completed") {',
      );
      lines.push("      stopHookContinued = true;");
      lines.push(
        '      return continueAfterStopHook(event, blocks.map(toBlockReason).join("\\n\\n"));',
      );
      lines.push("    }");
      lines.push("    if (stopHookFailures.length > 0) throw stopHookFailures[0];");
    }
    if (isSessionStopGate) {
      // See `OMP_SESSION_STOP_BLOCKING_EVENT` for the continue-once and
      // provider-error gates. Returning nothing lets the run settle and keeps
      // another extension's continuation request.
      lines.push("    const blocks = stopHookFailures.filter(isStopHookBlock);");
      lines.push(
        '    const endedOnError = (event.last_assistant_message as { stopReason?: unknown } | undefined)?.stopReason === "error";',
      );
      lines.push("    if (blocks.length > 0 && !event.stop_hook_active && !endedOnError) {");
      lines.push("      return {");
      lines.push("        continue: true,");
      lines.push(
        '        additionalContext: `Stop hook feedback:\\n${blocks.map(toBlockReason).join("\\n\\n")}`,',
      );
      lines.push("      };");
      lines.push("    }");
      lines.push("    if (stopHookFailures.length > 0) throw stopHookFailures[0];");
    }
    lines.push("  });");
    if (isSettleGate) {
      lines.push(`  pi.on("agent_settled", async () => {`);
      lines.push("    stopHookContinued = false;");
      lines.push("  });");
    }
  }
  return lines;
}

/**
 * Generate the rulesync-owned Pi extension (a TypeScript module with a
 * default-export factory receiving Pi's ExtensionAPI) that subscribes to the
 * mapped lifecycle events and executes the configured hook commands via the
 * platform shell. Handlers observe events, except on `tool_call` — Pi's tool
 * gate — where a hook command that exits non-zero denies the call with
 * `{ block: true, reason }`, and on `input` — Pi's prompt-submission gate —
 * where a non-zero exit cancels the prompt with the dialect's cancel result
 * (`{ action: "handled" }` for Pi, `{ handled: true }` for oh-my-pi), and
 * on `agent_before_settle` (Pi) / `session_stop` (oh-my-pi), where a stop
 * command exiting with code 2 asks the agent to continue once with the
 * command's output as feedback.
 * `postToolUse` and `postToolUseFailure` share Pi's `tool_result` event; the
 * latter's commands run only when `event.isError` is set.
 * Commands on the tool events receive Claude Code's hook input on stdin (see
 * `STDIN_PAYLOAD_EVENTS`), and a tool matcher is tested against both Pi's tool
 * name and its canonical Claude Code name. On `tool_call`, a command that exits
 * 0 with a JSON deny decision also denies the call, and one past its `timeout`
 * denies it unless the hook sets `failClosed: false`, mirroring the
 * OpenCode-style plugin.
 *
 * @see https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md
 */
export function generatePiExtensionCode({
  config,
  supportedEvents,
  eventMap,
  dialect = PI_EXTENSION_DIALECT,
}: {
  config: HooksConfig;
  supportedEvents: readonly string[];
  eventMap: Record<string, string>;
  dialect?: PiExtensionDialect;
}): string {
  const supported: Set<string> = new Set(supportedEvents);
  const configHooks = { ...config.hooks, ...config[dialect.overrideKey]?.hooks };
  const effectiveHooks: HooksConfig["hooks"] = {};

  for (const [event, defs] of Object.entries(configHooks)) {
    if (supported.has(event)) effectiveHooks[event] = defs;
  }

  const handlerGroups = collectPiHandlers({
    effectiveHooks,
    eventMap,
    extraEventNames: dialect.extraEventNames,
  });
  const subscriptionLines = buildSubscriptionLines(handlerGroups, dialect);
  const hasPromptGate = Boolean(handlerGroups[PI_PROMPT_BLOCKING_EVENT]);
  const hasSettleGate = Boolean(handlerGroups[PI_SETTLE_BLOCKING_EVENT]);
  const hasSessionStopGate = Boolean(handlerGroups[OMP_SESSION_STOP_BLOCKING_EVENT]);
  const allHandlers = Object.values(handlerGroups).flat();
  const needsToolHelpers = allHandlers.some(
    (h) => h.payload || (h.matcher && h.matcherSubject === "tool"),
  );
  const hasToolGate = Boolean(handlerGroups[PI_BLOCKING_EVENT]);
  const needsBlockReasonHelper =
    hasToolGate || hasPromptGate || hasSettleGate || hasSessionStopGate;

  const lines: string[] = ["// Generated by rulesync. Do not edit manually."];
  if (subscriptionLines.length === 0) {
    lines.push("export default function () {}");
    lines.push("");
    return lines.join("\n");
  }

  const importedTypes = [
    ...(hasSettleGate ? ["AgentBeforeSettleEvent", "AgentBeforeSettleEventResult"] : []),
    "ExtensionAPI",
    ...(hasPromptGate || needsToolHelpers ? ["ExtensionContext"] : []),
  ].join(", ");
  lines.push('import { spawn } from "node:child_process";');
  if (needsToolHelpers) {
    lines.push('import { homedir } from "node:os";');
    lines.push(
      dialect.usesWin32Path
        ? 'import { join as joinPath, resolve as resolvePath, win32 as win32Path } from "node:path";'
        : 'import { join as joinPath, resolve as resolvePath } from "node:path";',
    );
    lines.push('import { fileURLToPath } from "node:url";');
  }
  lines.push("");
  lines.push(`import type { ${importedTypes} } from ${JSON.stringify(dialect.typesPackage)};`);
  lines.push("");
  const helperBlocks: ReadonlyArray<readonly [boolean, readonly string[]]> = [
    [true, RUN_HELPER_LINES],
    [needsBlockReasonHelper, BLOCK_REASON_HELPER_LINES],
    [hasToolGate, TOOL_DECISION_HELPER_LINES],
    [
      needsToolHelpers,
      needsToolHelpers
        ? buildToolPayloadHelperLines(
            dialect,
            allHandlers.some((h) => h.observedPayload),
          )
        : [],
    ],
    [hasPromptGate, PROMPT_GATE_HELPER_LINES],
    [hasSettleGate || hasSessionStopGate, STOP_HOOK_BLOCK_HELPER_LINES],
    [hasSettleGate, STOP_HOOK_HELPER_LINES],
  ];
  for (const [included, block] of helperBlocks) {
    if (included) lines.push(...block, "");
  }
  lines.push("export default function (pi: ExtensionAPI) {");
  if (hasSettleGate) {
    // Per extension instance, so each session gets its own continue-once guard.
    lines.push("  let stopHookContinued = false;");
  }
  lines.push(...subscriptionLines);
  lines.push('  pi.on("session_shutdown", async () => {');
  lines.push("    for (const kill of [...runningHookCommands]) kill();");
  lines.push("  });");
  lines.push("}");
  lines.push("");
  return lines.join("\n");
}
