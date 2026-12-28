import { createHash } from "node:crypto";
import { join } from "node:path";

import { QWENCODE_DIR, QWENCODE_SETTINGS_FILE_NAME } from "../../constants/qwencode-paths.js";
import type { HooksConfig } from "../../types/hooks.js";
import {
  QWENCODE_HOOK_EVENTS,
  QWENCODE_TO_CANONICAL_EVENT_NAMES,
  CANONICAL_TO_QWENCODE_EVENT_NAMES,
} from "../../types/hooks.js";
import { quoteForLog } from "../../utils/control-characters.js";
import { readFileContentOrNull } from "../../utils/file.js";
import { blankBom } from "../../utils/jsonc.js";
import type { Logger } from "../../utils/logger.js";
import { compact } from "../../utils/object.js";
import { lookupOwn } from "../../utils/own-lookup.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";
import { isPlainObject, isStringArray } from "../../utils/type-guards.js";
import * as v from "../../utils/valibot.js";
import { applySharedConfigPatch, sharedConfigFileKey } from "../shared/shared-config-gateway.js";
import { normalizeExactNamesMatcher } from "./hook-matcher-tool-names.js";
import { readPreviouslyOwnedHooks } from "./hooks-ownership-lock.js";
import { mergeGeneratedHookLists } from "./preserve-unowned-hook-commands.js";
import type { RulesyncHooks } from "./rulesync-hooks.js";
import {
  buildImportedHooksConfig,
  emitKeywordFields,
  importKeywordFields,
  isSafeStringArray,
  type KeywordPassthroughFieldSpec,
} from "./tool-hooks-converter.js";
import {
  ToolHooks,
  type ToolHooksFromRulesyncHooksParams,
  type ToolHooksSettablePaths,
} from "./tool-hooks.js";

/**
 * Qwen Code reads a command hook `timeout` in seconds, but a value of 1000 or
 * more keeps its legacy millisecond meaning (Qwen Code v0.23.4, PR #11615).
 * http and prompt hooks are always seconds, and SDK-registered function hooks
 * keep milliseconds, so only command hooks are converted.
 * https://github.com/QwenLM/qwen-code/blob/main/packages/core/src/hooks/hook-timeout.ts
 */
const QWENCODE_LEGACY_MILLISECOND_TIMEOUT_THRESHOLD = 1000;

function isQwencodeLegacyMillisecondTimeout(timeout: number | undefined): timeout is number {
  return (
    typeof timeout === "number" &&
    Number.isFinite(timeout) &&
    timeout >= QWENCODE_LEGACY_MILLISECOND_TIMEOUT_THRESHOLD
  );
}

/**
 * The key of Qwen Code's persistent per-hook disable list inside the `hooks`
 * object of settings.json (v0.30.0, PR #19955). It sits beside the event
 * arrays and holds hook names or stable hook keys.
 * https://github.com/QwenLM/qwen-code/blob/v0.30.6/docs/users/features/hooks.md#disabling-individual-hooks
 */
const QWENCODE_DISABLED_LIST_KEY = "disabled";

/**
 * Keys Qwen Code reserves inside the `hooks` object for settings rather than
 * events (`HOOKS_CONFIG_FIELDS`); its registry never reads them as events.
 * @see https://github.com/QwenLM/qwen-code/blob/v0.30.6/packages/core/src/hooks/types.ts
 */
const QWENCODE_HOOKS_CONFIG_FIELDS: ReadonlySet<string> = new Set([
  "enabled",
  QWENCODE_DISABLED_LIST_KEY,
  "notifications",
]);

/**
 * Read a `timeout` the way Qwen Code does. Settings files are not type-checked
 * and Qwen Code coerces a numeric string such as `"60000"` with `Number()`, so
 * import accepts one too; a value that is not a finite number is dropped, since
 * Qwen Code falls back to the hook type's default for it.
 * https://github.com/QwenLM/qwen-code/blob/main/packages/core/src/hooks/hook-timeout.ts
 */
function readQwencodeTimeout(timeout: number | string | undefined): number | undefined {
  if (timeout === undefined) return undefined;
  if (typeof timeout === "string" && timeout.trim() === "") return undefined;
  const value = Number(timeout);
  return Number.isFinite(value) ? value : undefined;
}

/**
 * Canonical `timeout` is seconds. A command hook value below the threshold is
 * already read as seconds; a larger one can only be expressed in milliseconds.
 */
function canonicalTimeoutToQwencodeCommandTimeout(timeout: number | undefined): number | undefined {
  if (!isQwencodeLegacyMillisecondTimeout(timeout)) {
    return timeout;
  }
  return Math.round(timeout * 1000);
}

/**
 * Inverse of {@link canonicalTimeoutToQwencodeCommandTimeout}. A legacy
 * millisecond value such as `10000` imports as `10` seconds and regenerates
 * as `10`, which Qwen Code reads the same way.
 */
function qwencodeCommandTimeoutToCanonicalTimeout(timeout: number | undefined): number | undefined {
  if (!isQwencodeLegacyMillisecondTimeout(timeout)) {
    return timeout;
  }
  return timeout / 1000;
}

/**
 * Qwen Code v0.29.4 (PR #18975) spells the canonical `failClosed` as
 * `onFailure: "block"` on command and http hooks, turning a hook that cannot
 * start, errors or times out into a blocking decision. `"continue"` is the
 * default, so `false` is omitted on generate and read back from `"continue"`
 * on import. `"block"` is evaluated only for synchronous hooks on the eight
 * events below; elsewhere, and on a background `async` command hook, it has no
 * effect, so a `true` there is dropped with a warning.
 * https://github.com/QwenLM/qwen-code/blob/main/docs/users/features/hooks.md#block-the-action-when-a-hook-fails
 */
const QWENCODE_ON_FAILURE_FIELD: KeywordPassthroughFieldSpec = {
  canonical: "failClosed",
  tool: "onFailure",
  trueValue: "block",
  falseValue: "continue",
  hookTypes: new Set(["command", "http"]),
  events: new Set([
    "preToolUse",
    "postToolUse",
    "postToolBatch",
    "beforeSubmitPrompt",
    "userPromptExpansion",
    "preCompact",
    "permissionRequest",
    "todoCreated",
  ]),
  ignoredWhenFlags: ["async"],
};

/**
 * Qwen Code v0.29.9 (PR #19763): command, http and prompt hooks accept `if`,
 * one permission rule (e.g. `"Bash(rm *)"`) that limits the hook to the tool
 * calls it matches. An empty string means no condition.
 * https://github.com/QwenLM/qwen-code/blob/main/docs/users/features/hooks.md#filter-tool-hooks-by-their-arguments-with-if
 */
const QWENCODE_IF_HOOK_TYPES: ReadonlySet<string> = new Set(["command", "http", "prompt"]);

/**
 * The events on which Qwen Code evaluates `if`. On any other event a hook with
 * `if` never runs (Qwen Code warns when loading it).
 */
const QWENCODE_IF_EVENTS: ReadonlySet<string> = new Set([
  "preToolUse",
  "postToolUse",
  "postToolUseFailure",
  "permissionRequest",
  "permissionDenied",
]);

function hasIfCondition(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

/** The warning for an `if` on an event Qwen Code does not evaluate it on. */
function formatToolLessIfWarning(eventName: string): string {
  return `Qwen Code hook on ${quoteForLog(eventName)} has an "if" condition, which Qwen Code evaluates only on ${[...QWENCODE_IF_EVENTS].map((name) => `'${name}'`).join(", ")}; it will load the hook and never run it.`;
}

/**
 * Build a single Qwen Code hook object from a canonical hook definition.
 * Command-only fields (`args`/`async`/`env`/`shell`) are emitted only on command hooks
 * and http-only fields (`headers`/`allowedEnvVars`/`once`) only on http hooks,
 * matching upstream. `statusMessage` applies to both.
 * https://github.com/QwenLM/qwen-code/blob/main/docs/users/features/hooks.md
 */
function canonicalDefToQwencodeHook({
  def,
  eventName,
  logger,
}: {
  def: HooksConfig["hooks"][string][number];
  eventName: string;
  logger?: Logger;
}): Record<string, unknown> {
  const type = def.type ?? "command";
  const isHttp = type === "http";
  const isCommand = type === "command";
  const isPrompt = type === "prompt";
  return {
    type,
    ...compact({
      command: isHttp || isPrompt ? undefined : def.command,
      url: def.url,
      timeout: isCommand ? canonicalTimeoutToQwencodeCommandTimeout(def.timeout) : def.timeout,
      name: def.name,
      description: def.description,
      statusMessage: def.statusMessage,
      // Prompt-only per-hook fields (Qwen Code PR #3388): the LLM prompt body
      // (required upstream; `$ARGUMENTS` interpolation) and optional model
      // override.
      prompt: isPrompt ? def.prompt : undefined,
      model: isPrompt ? def.model : undefined,
      // Exec form (Qwen Code v0.29.2, PR #18818): with `args` present — an
      // empty list counts — `command` is spawned directly as an executable and
      // each element reaches it as one argument, with no shell. Commands are
      // written verbatim for Qwen Code, so `command` needs no rewriting here.
      args: isCommand ? def.args : undefined,
      // Command-only per-hook fields (Qwen Code PR #2827) — upstream documents
      // these for command hooks only, so gate on the command type explicitly.
      async: isCommand ? def.async : undefined,
      env: isCommand ? def.env : undefined,
      shell: isCommand ? def.shell : undefined,
      // Http-only per-hook fields (Qwen Code PR #2827).
      headers: isHttp ? def.headers : undefined,
      allowedEnvVars: isHttp ? def.allowedEnvVars : undefined,
      once: isHttp ? def.once : undefined,
      // Per-hook permission-rule filter (Qwen Code v0.29.9). Hooks of another
      // type carrying one are skipped before this point.
      if: QWENCODE_IF_HOOK_TYPES.has(type) && hasIfCondition(def.if) ? def.if : undefined,
      // Per-hook switch (Qwen Code v0.30.0, PR #19955): `false` keeps the hook
      // configured but not run. Qwen Code's registry reads it on every hook
      // type, so it is written as authored.
      enabled: def.enabled,
    }),
    ...emitKeywordFields({
      def,
      hookType: type,
      eventName,
      fields: [QWENCODE_ON_FAILURE_FIELD],
      warn: (message) => logger?.warn(message),
    }),
  };
}

/**
 * Whether a canonical hook with an `if` condition can be written for Qwen
 * Code, warning about the reason when it cannot or when Qwen Code will not
 * run it:
 * - A hook type Qwen Code does not read `if` on (`function`) is skipped, since
 *   emitting it without the condition would make it fire on every call its
 *   matcher selects.
 * - On an event without a tool, Qwen Code loads the hook but never runs it;
 *   it is still written as authored, with a warning.
 */
function isIfConditionWritable({
  def,
  eventName,
  logger,
}: {
  def: HooksConfig["hooks"][string][number];
  eventName: string;
  logger?: Logger;
}): boolean {
  if (!hasIfCondition(def.if)) return true;
  const type = def.type ?? "command";
  if (!QWENCODE_IF_HOOK_TYPES.has(type)) {
    logger?.warn(
      `Skipped a Qwen Code "${type}" hook on '${eventName}' with an "if" condition: Qwen Code reads "if" on command, http and prompt hooks only, and without it the hook would run on every call its matcher selects.`,
    );
    return false;
  }
  if (!QWENCODE_IF_EVENTS.has(eventName)) {
    logger?.warn(formatToolLessIfWarning(eventName));
  }
  return true;
}

/**
 * In the exec form Qwen Code looks `command` up as one executable, so a bare
 * name holding whitespace (`node check.js`) cannot be found; upstream loads
 * such a hook with a warning. A path (with `/` or `\`) may contain spaces.
 */
function warnOnExecFormCommandWithWhitespace({
  def,
  eventName,
  logger,
}: {
  def: HooksConfig["hooks"][string][number];
  eventName: string;
  logger?: Logger;
}): void {
  const command = def.command;
  if (
    (def.type ?? "command") !== "command" ||
    def.args === undefined ||
    typeof command !== "string" ||
    !/\s/.test(command) ||
    command.includes("/") ||
    command.includes("\\")
  ) {
    return;
  }
  logger?.warn(
    `Qwen Code exec-form hook on '${eventName}' has whitespace in its 'command' ("${command}"); with 'args' set, 'command' must be the executable alone, so move its arguments into 'args'.`,
  );
}

/**
 * Whether a `qwencode.hooks` event name is a key Qwen Code reserves inside
 * `hooks` for settings, warning that it is skipped: written as an event it
 * would never run, and a `disabled` one would collide with the disable list.
 */
function isReservedQwencodeHooksKey({ key, logger }: { key: string; logger?: Logger }): boolean {
  if (!QWENCODE_HOOKS_CONFIG_FIELDS.has(key)) return false;
  logger?.warn(
    `Skipped the "qwencode.hooks" key ${quoteForLog(key)}: Qwen Code reserves it inside "hooks" for settings, not an event${key === QWENCODE_DISABLED_LIST_KEY ? '; author the disable list as "qwencode.hooksDisabled"' : ""}.`,
  );
  return true;
}

/**
 * Qwen Code splits a matcher on `|` and trims each name, but reads a comma as
 * part of a regex, so `Edit, Write` is written as `Edit|Write`. A `fileChanged`
 * matcher is a file name, which may have a comma, and is kept as written.
 * @see https://github.com/QwenLM/qwen-code/blob/1baf3cd/packages/core/src/hooks/hook-matcher.ts
 */
function toQwencodeMatcher({ matcher, eventName }: { matcher: string; eventName: string }): string {
  return matcher.includes(",") && eventName !== "fileChanged"
    ? normalizeExactNamesMatcher(matcher)
    : matcher;
}

/**
 * Convert canonical hooks config to Qwen Code format.
 * Filters shared hooks to QWENCODE_HOOK_EVENTS, merges config.qwencode?.hooks,
 * then converts to PascalCase and Qwen Code matcher/hooks structure.
 *
 * Qwen Code documents `$QWEN_PROJECT_DIR` for hook commands, so no prefixing
 * is needed here — commands are passed through verbatim and any such variable
 * reference stays intact for Qwen Code to expand.
 */
function canonicalToQwencodeHooks(config: HooksConfig, logger?: Logger): Record<string, unknown[]> {
  const qwencodeSupported: Set<string> = new Set(QWENCODE_HOOK_EVENTS);
  const sharedHooks: HooksConfig["hooks"] = {};
  for (const [event, defs] of Object.entries(config.hooks)) {
    if (qwencodeSupported.has(event)) {
      sharedHooks[event] = defs;
    }
  }
  const effectiveHooks: HooksConfig["hooks"] = {
    ...sharedHooks,
    ...config.qwencode?.hooks,
  };
  // Qwen Code documents exactly four hook executor types; other canonical
  // types (`agent`, `mcp_tool`) have no Qwen equivalent and are skipped (the
  // HooksProcessor warns about them).
  const qwencodeSupportedTypes = new Set(["command", "prompt", "http", "function"]);
  const qwencode: Record<string, unknown[]> = {};
  for (const [eventName, definitions] of Object.entries(effectiveHooks)) {
    const qwencodeEventName =
      lookupOwn({ record: CANONICAL_TO_QWENCODE_EVENT_NAMES, key: eventName }) ?? eventName;
    if (isReservedQwencodeHooksKey({ key: qwencodeEventName, logger })) continue;
    const byMatcher = new Map<string, HooksConfig["hooks"][string]>();
    for (const def of definitions) {
      if (!qwencodeSupportedTypes.has(def.type ?? "command")) continue;
      if (!isIfConditionWritable({ def, eventName, logger })) continue;
      warnOnExecFormCommandWithWhitespace({ def, eventName, logger });
      // A prompt hook without a prompt body loads in Qwen Code and then fails
      // silently at runtime, so surface the misconfiguration at generate time.
      if (def.type === "prompt" && !def.prompt) {
        logger?.warn(
          `Qwen Code prompt hook on '${eventName}' has no 'prompt' field; Qwen Code will load it and fail it at runtime.`,
        );
      }
      const key = toQwencodeMatcher({ matcher: def.matcher ?? "", eventName });
      const list = byMatcher.get(key);
      if (list) list.push(def);
      else byMatcher.set(key, [def]);
    }
    const entries: unknown[] = [];
    for (const [matcherKey, defs] of byMatcher) {
      const hooks = defs.map((def) => canonicalDefToQwencodeHook({ def, eventName, logger }));
      // A matcher group runs sequentially when any of its definitions opt in.
      // Qwen Code defaults to parallel execution, so only emit when true.
      // The order holds inside this group only, not across matchers.
      const sequential = defs.some((def) => def.sequential === true);
      const group: Record<string, unknown> = matcherKey
        ? { matcher: matcherKey, hooks }
        : { hooks };
      if (sequential) {
        group.sequential = true;
      }
      entries.push(group);
    }
    qwencode[qwencodeEventName] = entries;
  }
  return qwencode;
}

/**
 * Qwen Code hook entry as stored in each matcher group's `hooks` array.
 * Uses `v.looseObject` so that unknown fields added by future Qwen Code
 * versions are accepted and silently ignored during import.
 */
const QwencodeHookEntrySchema = v.looseObject({
  type: v.optional(v.string()),
  command: v.optional(v.string()),
  // Exec-form argument list (Qwen Code v0.29.2, PR #18818). Read as `unknown`
  // so a malformed value is handled by `readQwencodeArgs` instead of failing
  // the whole matcher group.
  args: v.optional(v.unknown()),
  // Target URL for `http` hooks (the hook POSTs JSON to this URL).
  url: v.optional(v.string()),
  // A numeric string is accepted because Qwen Code honors one; see
  // `readQwencodeTimeout`.
  timeout: v.optional(v.union([v.number(), v.string()])),
  name: v.optional(v.string()),
  description: v.optional(v.string()),
  // Progress text shown while the hook runs (command and http hooks).
  statusMessage: v.optional(v.string()),
  // Command-hook fields (Qwen Code PR #2827): background execution, extra
  // subprocess env vars, and shell interpreter selection.
  async: v.optional(v.boolean()),
  env: v.optional(v.record(v.string(), v.string())),
  shell: v.optional(v.string()),
  // Http-hook fields (Qwen Code PR #2827): request headers, env-var allowlist
  // for `${VAR}` interpolation, and once-per-session execution.
  headers: v.optional(v.record(v.string(), v.string())),
  allowedEnvVars: v.optional(v.array(v.string())),
  once: v.optional(v.boolean()),
  // Prompt-hook fields (Qwen Code PR #3388): the LLM prompt body (required
  // upstream) and optional model override.
  prompt: v.optional(v.string()),
  model: v.optional(v.string()),
  // Command/http failure handling (Qwen Code v0.29.4) and the per-hook
  // permission-rule filter (v0.29.9). Read as `unknown` so a malformed value is
  // handled per hook instead of failing the whole matcher group.
  onFailure: v.optional(v.unknown()),
  if: v.optional(v.unknown()),
  // Per-hook switch (Qwen Code v0.30.0). Read as `unknown` because Qwen Code
  // ignores a value that is not a boolean (and runs the hook) instead of
  // skipping the hook.
  enabled: v.optional(v.unknown()),
});

/**
 * A matcher group entry in a Qwen Code event array.
 * Each event maps to an array of these groups. The `sequential` flag (parallel
 * by default) makes the group's hooks run one after another.
 */
const QwencodeMatcherEntrySchema = v.looseObject({
  matcher: v.optional(v.string()),
  hooks: v.optional(v.array(QwencodeHookEntrySchema)),
  sequential: v.optional(v.boolean()),
});

type QwencodeArgsReadResult =
  | { readonly invalid: false; readonly args: string[] | undefined }
  | { readonly invalid: true; readonly reason: "not-string-list" | "control-char" };

const QWENCODE_INVALID_ARGS_WARNINGS: Record<
  "not-string-list" | "control-char",
  (eventName: string) => string
> = {
  "not-string-list": (eventName) =>
    `Skipped a Qwen Code command hook on '${eventName}': its "args" is not a list of strings, so Qwen Code does not run it.`,
  "control-char": (eventName) =>
    `Skipped a Qwen Code command hook on '${eventName}': an "args" entry contains a newline, carriage return or NUL. Qwen Code runs it, but Rulesync cannot represent it, so the hook will be dropped from settings.json on the next generate unless it is rewritten without them.`,
};

/**
 * Read a hook's exec-form `args`, which only command hooks carry. Either kind
 * of invalid value skips the hook, since importing it as a bare shell-form
 * `command` would make it run, with none of its arguments, on the next
 * generate:
 * - `not-string-list`: Qwen Code skips such a hook rather than falling back to
 *   the shell, so it never runs.
 * - `control-char`: an entry holds a newline, carriage return or NUL. Qwen Code
 *   runs it, but the canonical `safeString` cannot represent it.
 */
function readQwencodeArgs({
  args,
  isCommand,
}: {
  args: unknown;
  isCommand: boolean;
}): QwencodeArgsReadResult {
  if (!isCommand || args === undefined) return { invalid: false, args: undefined };
  if (!isStringArray(args)) return { invalid: true, reason: "not-string-list" };
  if (!isSafeStringArray(args)) return { invalid: true, reason: "control-char" };
  return { invalid: false, args: [...args] };
}

/**
 * Preserve every documented Qwen Code hook type (`command`, `prompt`, `http`,
 * `function`); anything else is read as `command`.
 */
function readQwencodeHookType(
  type: string | undefined,
): "command" | "prompt" | "http" | "function" {
  return type === "command" || type === "prompt" || type === "http" || type === "function"
    ? type
    : "command";
}

/**
 * Read a hook's `if` condition, which Qwen Code reads on command, http and
 * prompt hooks. `if` narrows when the hook runs, like `matcher`: importing the
 * hook without an unusable condition (not a string, or holding a newline,
 * carriage return or NUL) would make it fire on every call its matcher
 * selects, so such a hook is reported as invalid and skipped. An empty string
 * carries no condition.
 */
function readQwencodeIf({
  value,
  hookType,
}: {
  value: unknown;
  hookType: string;
}):
  | { readonly invalid: false; readonly condition: string | undefined }
  | { readonly invalid: true } {
  if (!QWENCODE_IF_HOOK_TYPES.has(hookType) || value === undefined || value === "") {
    return { invalid: false, condition: undefined };
  }
  if (typeof value !== "string" || !isSafeStringArray([value])) return { invalid: true };
  return { invalid: false, condition: value };
}

/**
 * Warn about an imported `if` that Qwen Code does not act on, as generate
 * does for the same hook:
 * - On a hook type Qwen Code does not document `if` for (`function`), the
 *   condition is dropped. Qwen Code skips a `function` hook without a
 *   `callback`, which settings.json cannot give it, so dropping the condition
 *   changes nothing Qwen Code runs.
 * - On an event without a tool, Qwen Code loads the hook and never runs it;
 *   the condition is kept so the hook round-trips as written.
 * @see https://github.com/QwenLM/qwen-code/blob/v0.30.0/packages/core/src/hooks/hookRegistry.ts
 * @see https://github.com/QwenLM/qwen-code/blob/v0.30.0/packages/core/src/hooks/hook-if-condition.ts
 */
function warnOnIgnoredQwencodeIf({
  value,
  hookType,
  condition,
  eventName,
  logger,
}: {
  value: unknown;
  hookType: string;
  condition: string | undefined;
  eventName: string;
  logger?: Logger;
}): void {
  if (!QWENCODE_IF_HOOK_TYPES.has(hookType)) {
    if (value !== undefined && value !== "") {
      logger?.warn(
        `Dropped the "if" condition (${quoteValueForWarning(value)}) of a Qwen Code "${hookType}" hook on ${quoteForLog(eventName)}: Qwen Code reads "if" on command, http and prompt hooks only.`,
      );
    }
    return;
  }
  if (condition !== undefined && !QWENCODE_IF_EVENTS.has(eventName)) {
    logger?.warn(formatToolLessIfWarning(eventName));
  }
}

/**
 * Read a hook's `enabled` switch. Qwen Code ignores a value that is not a
 * boolean and runs the hook, so such a value is dropped with a warning.
 */
function readQwencodeEnabled({
  value,
  hookType,
  eventName,
  logger,
}: {
  value: unknown;
  hookType: string;
  eventName: string;
  logger?: Logger;
}): boolean | undefined {
  if (value === undefined || typeof value === "boolean") return value;
  logger?.warn(
    `Dropped the "enabled" value (${quoteValueForWarning(value)}) of a Qwen Code "${hookType}" hook on ${quoteForLog(eventName)}: it is not a boolean, so Qwen Code ignores it and runs the hook.`,
  );
  return undefined;
}

/**
 * Convert a single parsed Qwen Code matcher group into canonical hook definitions.
 * Returns `undefined` for a hook that must be skipped.
 */
function qwencodeHookEntryToCanonical({
  hook,
  sequential,
  matcher,
  eventName,
  logger,
}: {
  hook: v.InferOutput<typeof QwencodeHookEntrySchema>;
  sequential: boolean;
  matcher: string | undefined;
  eventName: string;
  logger?: Logger;
}): HooksConfig["hooks"][string][number] | undefined {
  const h = hook;
  const hookType = readQwencodeHookType(h.type);
  const isHttp = hookType === "http";
  const isCommand = hookType === "command";
  const isPrompt = hookType === "prompt";
  // The canonical schema restricts `shell` to the two values Qwen accepts;
  // drop anything else rather than failing the whole import.
  const shell = h.shell === "bash" || h.shell === "powershell" ? h.shell : undefined;
  const argsResult = readQwencodeArgs({ args: h.args, isCommand });
  if (argsResult.invalid) {
    logger?.warn(QWENCODE_INVALID_ARGS_WARNINGS[argsResult.reason](eventName));
    return undefined;
  }
  const ifResult = readQwencodeIf({ value: h.if, hookType });
  if (ifResult.invalid) {
    logger?.warn(
      `Skipped a Qwen Code "${hookType}" hook on '${eventName}': its "if" (${quoteValueForWarning(h.if)}) is not a single-line string, and importing the hook without it would make it run on every call its matcher selects.`,
    );
    return undefined;
  }
  warnOnIgnoredQwencodeIf({
    value: h.if,
    hookType,
    condition: ifResult.condition,
    eventName,
    logger,
  });
  const timeout = readQwencodeTimeout(h.timeout);
  const enabled = readQwencodeEnabled({ value: h.enabled, hookType, eventName, logger });
  return {
    type: hookType,
    ...compact({
      command: h.command,
      url: h.url,
      timeout: isCommand ? qwencodeCommandTimeoutToCanonicalTimeout(timeout) : timeout,
      name: h.name,
      description: h.description,
      // `statusMessage` applies to both command and http hooks.
      statusMessage: h.statusMessage,
      // Exec-form argument list (Qwen Code v0.29.2) — command type only.
      args: argsResult.args,
      // Command-only per-hook fields (Qwen Code PR #2827) — command type only.
      async: isCommand ? h.async : undefined,
      env: isCommand ? h.env : undefined,
      shell: isCommand ? shell : undefined,
      // Http-only per-hook fields (Qwen Code PR #2827).
      headers: isHttp ? h.headers : undefined,
      allowedEnvVars: isHttp ? h.allowedEnvVars : undefined,
      once: isHttp ? h.once : undefined,
      // Prompt-only per-hook fields (Qwen Code PR #3388).
      prompt: isPrompt ? h.prompt : undefined,
      model: isPrompt ? h.model : undefined,
      if: ifResult.condition,
      enabled,
      sequential: sequential ? true : undefined,
      matcher,
    }),
    ...importKeywordFields({
      h,
      hookType,
      eventName,
      fields: [QWENCODE_ON_FAILURE_FIELD],
      warn: (message) => logger?.warn(message),
    }),
  };
}

function qwencodeMatcherEntryToCanonical({
  entry,
  eventName,
  logger,
}: {
  entry: v.InferOutput<typeof QwencodeMatcherEntrySchema>;
  eventName: string;
  logger?: Logger;
}): HooksConfig["hooks"][string] {
  const sequential = entry.sequential === true;
  const matcher =
    entry.matcher !== undefined && entry.matcher !== null && entry.matcher !== ""
      ? entry.matcher
      : undefined;
  return (entry.hooks ?? []).flatMap((hook) => {
    const def = qwencodeHookEntryToCanonical({ hook, sequential, matcher, eventName, logger });
    return def ? [def] : [];
  });
}

/**
 * Extract hooks from Qwen Code settings.json into canonical format.
 */
function qwencodeHooksToCanonical({
  qwencodeHooks,
  logger,
}: {
  qwencodeHooks: unknown;
  logger?: Logger;
}): HooksConfig["hooks"] {
  if (qwencodeHooks === null || qwencodeHooks === undefined || typeof qwencodeHooks !== "object") {
    return {};
  }
  const canonical: HooksConfig["hooks"] = {};
  for (const [qwencodeEventName, matcherEntries] of Object.entries(qwencodeHooks)) {
    // Reserved settings keys sit beside the events; the persistent disable
    // list among them is read by `readQwencodeDisabledList`.
    if (QWENCODE_HOOKS_CONFIG_FIELDS.has(qwencodeEventName)) continue;
    const eventName =
      lookupOwn({ record: QWENCODE_TO_CANONICAL_EVENT_NAMES, key: qwencodeEventName }) ??
      qwencodeEventName;
    if (!Array.isArray(matcherEntries)) continue;
    const defs: HooksConfig["hooks"][string] = [];
    for (const rawEntry of matcherEntries) {
      const parseResult = v.safeParse(QwencodeMatcherEntrySchema, rawEntry);
      if (!parseResult.success) continue;
      defs.push(...qwencodeMatcherEntryToCanonical({ entry: parseResult.data, eventName, logger }));
    }
    if (defs.length > 0) {
      canonical[eventName] = defs;
    }
  }
  return canonical;
}

/**
 * The fields that decide what a hook runs, as Qwen Code hashes them into its
 * stable hook key; cosmetic fields, `if` and `onFailure` are left out.
 * @see https://github.com/QwenLM/qwen-code/blob/v0.30.6/packages/core/src/hooks/hook-key.ts
 */
function qwencodeHookIdentityJson(hook: Record<string, unknown>): string {
  switch (hook.type) {
    case "command":
      return JSON.stringify(
        Array.isArray(hook.args)
          ? { type: "command", command: hook.command, args: hook.args }
          : { type: "command", command: hook.command },
      );
    case "http":
      return JSON.stringify({ type: "http", url: hook.url });
    case "prompt":
      return JSON.stringify({ type: "prompt", prompt: hook.prompt });
    case "function":
      return JSON.stringify({ type: "function", id: hook.id ?? hook.name ?? "unknown" });
    default:
      return JSON.stringify({ type: hook.type });
  }
}

/**
 * The stable key Qwen Code gives a settings hook and accepts in
 * `hooks.disabled`: `v1:<Event>:<matcher or *>:<16 hex chars>`, the hex being
 * the start of the SHA-256 of {@link qwencodeHookIdentityJson}.
 */
function computeQwencodeHookKey({
  hook,
  eventName,
  matcher,
}: {
  hook: Record<string, unknown>;
  eventName: string;
  matcher: string | undefined;
}): string {
  const digest = createHash("sha256")
    .update(qwencodeHookIdentityJson(hook))
    .digest("hex")
    .slice(0, 16);
  return `v1:${eventName}:${matcher === undefined || matcher === "" ? "*" : matcher}:${digest}`;
}

/**
 * Qwen Code's `$VAR` / `${VAR}` reference, which it expands in hook settings
 * before matching `hooks.disabled` entries against anything but a command
 * hook's `command` and `args` (those use the literal text).
 * @see https://github.com/QwenLM/qwen-code/blob/v0.30.6/packages/core/src/utils/envVarResolver.ts
 */
const QWENCODE_ENV_REFERENCE = /\$(?:\w+|\{[^}]+\})/;

function hasEnvReference(value: unknown): boolean {
  return typeof value === "string" && QWENCODE_ENV_REFERENCE.test(value);
}

/**
 * Whether Qwen Code computes a hook's name or key from a value Rulesync
 * cannot know: an environment reference in its name, matcher, http `url` or
 * prompt.
 */
function hasUncheckableIdentity({
  hook,
  matcher,
}: {
  hook: Record<string, unknown>;
  matcher: string | undefined;
}): boolean {
  return (
    hasEnvReference(matcher) ||
    hasEnvReference(hook.name) ||
    (hook.type === "http" && hasEnvReference(hook.url)) ||
    (hook.type === "prompt" && hasEnvReference(hook.prompt))
  );
}

type QwencodeHookIdentifiers = {
  readonly identifiers: ReadonlySet<string>;
  /** How many hooks have a name or key Rulesync could not compute exactly. */
  readonly unchecked: number;
};

/**
 * Every `hooks.disabled` entry that would switch off one of the given hooks:
 * each hook's non-empty `name` and its stable key. With `onlyEnabled`, hooks
 * already switched off by `"enabled": false` are left out.
 */
function collectQwencodeHookIdentifiers({
  hooks,
  onlyEnabled,
}: {
  hooks: Record<string, unknown>;
  onlyEnabled: boolean;
}): QwencodeHookIdentifiers {
  const identifiers = new Set<string>();
  let unchecked = 0;
  for (const [eventName, groups] of Object.entries(hooks)) {
    if (QWENCODE_HOOKS_CONFIG_FIELDS.has(eventName) || !Array.isArray(groups)) continue;
    for (const group of groups) {
      if (!isPlainObject(group) || !Array.isArray(group.hooks)) continue;
      const matcher = typeof group.matcher === "string" ? group.matcher : undefined;
      for (const hook of group.hooks) {
        if (!isPlainObject(hook) || (onlyEnabled && hook.enabled === false)) continue;
        if (typeof hook.name === "string" && hook.name !== "") identifiers.add(hook.name);
        identifiers.add(computeQwencodeHookKey({ hook, eventName, matcher }));
        if (hasUncheckableIdentity({ hook, matcher })) unchecked++;
      }
    }
  }
  return { identifiers, unchecked };
}

/**
 * Take the reserved settings fields ({@link QWENCODE_HOOKS_CONFIG_FIELDS}) out
 * of the existing settings.json, so the hook merge sees only event arrays.
 * `disabledList` is `undefined` when the file has no such key (or cannot be
 * parsed); otherwise it holds the value as found, malformed or not.
 * `otherFields` holds the rest (`enabled`, `notifications`): Qwen Code does
 * not document them and Rulesync has no source for them, so they are written
 * back as found.
 */
function splitExistingQwencodeConfigFields(existingContent: string): {
  disabledList: { readonly value: unknown } | undefined;
  otherFields: Record<string, unknown>;
  eventsContent: string;
  /** The file's top-level switch, set beside the fields. */
  disableAllHooks?: unknown;
} {
  const none = { disabledList: undefined, otherFields: {}, eventsContent: existingContent };
  let parsed: unknown;
  try {
    parsed = JSON.parse(blankBom(existingContent));
  } catch {
    return none;
  }
  if (!isPlainObject(parsed) || !isPlainObject(parsed.hooks)) return none;
  const entries = Object.entries(parsed.hooks);
  const fields = entries.filter(([key]) => QWENCODE_HOOKS_CONFIG_FIELDS.has(key));
  if (fields.length === 0) return none;
  const { [QWENCODE_DISABLED_LIST_KEY]: value, ...otherFields } = Object.fromEntries(fields);
  return {
    disabledList: Object.hasOwn(parsed.hooks, QWENCODE_DISABLED_LIST_KEY) ? { value } : undefined,
    otherFields,
    disableAllHooks: parsed.disableAllHooks,
    eventsContent: JSON.stringify({
      ...parsed,
      hooks: Object.fromEntries(entries.filter(([key]) => !QWENCODE_HOOKS_CONFIG_FIELDS.has(key))),
    }),
  };
}

function formatEntryList(entries: readonly string[]): string {
  return entries.map((entry) => quoteForLog(entry)).join(", ");
}

/** The note a warning carries when some hooks could not be matched exactly. */
function formatUncheckedNote(unchecked: number): string {
  return unchecked === 0
    ? ""
    : ` The name or key of ${unchecked} hook(s) could not be checked: their name, matcher, http url or prompt holds a "$VAR" reference, and Qwen Code matches entries against the value after expanding environment variables.`;
}

function stringEntries(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === "string")
    : [];
}

/**
 * Warn about `hooks.disabled` entries that switch off a hook the source
 * writes as enabled, whether the list is authored or kept from the file, so
 * no hook is switched off silently (an import turns the entries
 * `qwen hooks disable` wrote into an authored list).
 */
function warnOnEntriesDisablingEnabledHooks({
  entries,
  enabledGenerated,
  authored,
  logger,
}: {
  entries: readonly string[];
  enabledGenerated: QwencodeHookIdentifiers;
  authored: boolean;
  logger?: Logger;
}): void {
  const matched = entries.filter((entry) => enabledGenerated.identifiers.has(entry));
  if (matched.length === 0) return;
  const note = formatUncheckedNote(enabledGenerated.unchecked);
  logger?.warn(
    authored
      ? `"qwencode.hooksDisabled" switches off hook(s) the Rulesync source keeps enabled: ${formatEntryList(matched)}. If that is intended, set "enabled": false on those hooks instead; otherwise remove the entries.${note}`
      : `Kept the "hooks.disabled" list already in settings.json because "qwencode.hooksDisabled" is not set; it switches off hook(s) the Rulesync source keeps enabled: ${formatEntryList(matched)}. Remove those entries (for example with "qwen hooks enable") or set "qwencode.hooksDisabled" to manage the list from Rulesync.${note}`,
  );
}

/**
 * Warn about entries of the kept `hooks.disabled` list that match no hook in
 * the written file while the name or key of an enabled hook could not be
 * checked: one of them may be what switches that hook off.
 */
function warnOnUncheckedKeptEntries({
  entries,
  enabledGenerated,
  written,
  logger,
}: {
  entries: readonly string[];
  enabledGenerated: QwencodeHookIdentifiers;
  written: QwencodeHookIdentifiers;
  logger?: Logger;
}): void {
  if (enabledGenerated.unchecked === 0) return;
  const unmatched = entries.filter((entry) => entry !== "" && !written.identifiers.has(entry));
  if (unmatched.length === 0) return;
  logger?.warn(
    `Kept the "hooks.disabled" list already in settings.json because "qwencode.hooksDisabled" is not set; ${formatEntryList(unmatched)} matches no hook name or key Rulesync could compute, and may switch off a hook the Rulesync source keeps enabled.${formatUncheckedNote(enabledGenerated.unchecked)} Check with "qwen hooks list", or set "qwencode.hooksDisabled" to manage the list from Rulesync.`,
  );
}

/**
 * Warn about authored entries that match no hook in the written file. A
 * project list applies only to that project's own hooks, so such an entry
 * does nothing; a user list also reaches project and system hooks, so such
 * an entry may be meant for one of them.
 */
function warnOnUnmatchedAuthoredEntries({
  authored,
  written,
  global,
  logger,
}: {
  authored: readonly string[];
  written: QwencodeHookIdentifiers;
  global: boolean;
  logger?: Logger;
}): void {
  const unmatched = authored.filter((entry) => !written.identifiers.has(entry));
  if (unmatched.length === 0) return;
  const listed = `"qwencode.hooksDisabled" lists ${unmatched.length} ${unmatched.length === 1 ? "entry" : "entries"} matching no hook name or hook key in the ${global ? "user" : "project"} settings.json: ${formatEntryList(unmatched)}.`;
  const note = formatUncheckedNote(written.unchecked);
  logger?.warn(
    global
      ? `${listed} A user-scope "hooks.disabled" also switches off project and system hooks with that name or key, in every project; make sure that is intended.${note}`
      : `${listed} Qwen Code applies a project's "hooks.disabled" only to that project's own hooks, so it cannot switch off a user or system hook; list such a hook in the user settings (generate with --global) instead.${note}`,
  );
}

/**
 * Warn about entries of the list in the file that an authored list drops
 * while they still switch off a hook written as enabled: Qwen Code runs those
 * hooks again.
 */
function warnOnDroppedExistingEntries({
  authored,
  existing,
  writtenEnabled,
  logger,
}: {
  authored: readonly string[];
  existing: { readonly value: unknown } | undefined;
  writtenEnabled: QwencodeHookIdentifiers;
  logger?: Logger;
}): void {
  const kept = new Set(authored);
  const dropped = stringEntries(existing?.value).filter(
    (entry) => !kept.has(entry) && writtenEnabled.identifiers.has(entry),
  );
  if (dropped.length === 0) return;
  logger?.warn(
    `Replaced the "hooks.disabled" list in settings.json with "qwencode.hooksDisabled", dropping entries that switched off hook(s) written as enabled, which Qwen Code will run again: ${formatEntryList(dropped)}. Add them to "qwencode.hooksDisabled" to keep those hooks off.${formatUncheckedNote(writtenEnabled.unchecked)}`,
  );
}

/**
 * Decide the `hooks.disabled` list to write:
 * - `qwencode.hooksDisabled` in the source wins, as authored.
 * - Otherwise the list already in the file is kept as found, the way
 *   `disableAllHooks` is, so a hook switched off with `qwen hooks disable`
 *   stays off.
 * Either way, an entry that switches off a hook the source writes as enabled
 * is reported rather than left silent, and so is an authored entry that
 * matches no hook in the file, a kept entry that may switch off a hook whose
 * name or key could not be checked, or an entry of the file's list that an
 * authored list drops while it still switches off a written hook.
 */
function resolveQwencodeDisabledList({
  authored,
  existing,
  generatedHooks,
  writtenHooks,
  global,
  logger,
}: {
  authored: readonly string[] | undefined;
  existing: { readonly value: unknown } | undefined;
  generatedHooks: Record<string, unknown>;
  writtenHooks: Record<string, unknown>;
  global: boolean;
  logger?: Logger;
}): { readonly value: unknown } | undefined {
  const enabledGenerated = collectQwencodeHookIdentifiers({
    hooks: generatedHooks,
    onlyEnabled: true,
  });
  if (authored === undefined) {
    if (existing !== undefined) {
      warnOnEntriesDisablingEnabledHooks({
        entries: stringEntries(existing.value),
        enabledGenerated,
        authored: false,
        logger,
      });
      warnOnUncheckedKeptEntries({
        entries: stringEntries(existing.value),
        enabledGenerated,
        written: collectQwencodeHookIdentifiers({ hooks: writtenHooks, onlyEnabled: false }),
        logger,
      });
    }
    return existing;
  }
  warnOnEntriesDisablingEnabledHooks({
    entries: authored,
    enabledGenerated,
    authored: true,
    logger,
  });
  warnOnUnmatchedAuthoredEntries({
    authored,
    written: collectQwencodeHookIdentifiers({ hooks: writtenHooks, onlyEnabled: false }),
    global,
    logger,
  });
  warnOnDroppedExistingEntries({
    authored,
    existing,
    writtenEnabled: collectQwencodeHookIdentifiers({ hooks: writtenHooks, onlyEnabled: true }),
    logger,
  });
  return { value: [...authored] };
}

/**
 * Read `hooks.disabled` from Qwen Code settings.json for the `qwencode`
 * override block. Qwen Code ignores entries that are not non-empty strings,
 * so they are left out. A list holding an entry the canonical `safeString`
 * cannot represent (a newline, carriage return or NUL) is not imported at
 * all: generate then keeps the file's own list instead of dropping the entry
 * and switching its hook back on.
 */
function readQwencodeDisabledList({
  value,
  logger,
}: {
  value: unknown;
  logger?: Logger;
}): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    logger?.warn(
      `Did not import "hooks.disabled" (${quoteValueForWarning(value)}) from Qwen Code settings.json: it is not a list, so Qwen Code ignores it.`,
    );
    return undefined;
  }
  const entries = value.filter(
    (entry): entry is string => typeof entry === "string" && entry !== "",
  );
  if (!isSafeStringArray(entries)) {
    logger?.warn(
      `Did not import "hooks.disabled" from Qwen Code settings.json: an entry contains a newline, carriage return or NUL, which Rulesync cannot represent. Generate keeps the list already in settings.json while "qwencode.hooksDisabled" is not set.`,
    );
    return undefined;
  }
  return entries;
}

export class QwencodeHooks extends ToolHooks {
  override isDeletable(): boolean {
    return false;
  }

  static getSettablePaths(_options: { global?: boolean } = {}): ToolHooksSettablePaths {
    return { relativeDirPath: QWENCODE_DIR, relativeFilePath: QWENCODE_SETTINGS_FILE_NAME };
  }

  static async fromRulesyncHooks({
    outputRoot = process.cwd(),
    rulesyncHooks,
    validate = true,
    global = false,
    preserveUnowned = false,
    logger,
  }: ToolHooksFromRulesyncHooksParams & { global?: boolean }): Promise<QwencodeHooks> {
    const paths = QwencodeHooks.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const existingContent = (await readFileContentOrNull(filePath)) ?? JSON.stringify({}, null, 2);
    const {
      disabledList: existingDisabledList,
      otherFields,
      eventsContent,
      disableAllHooks: existingDisableAllHooks,
    } = splitExistingQwencodeConfigFields(existingContent);
    const config = rulesyncHooks.getJson();
    const previouslyOwned = preserveUnowned
      ? await readPreviouslyOwnedHooks({ outputRoot, relativeDirPath: paths.relativeDirPath })
      : undefined;
    // A preserved third-party group keeps its own `sequential` flag: the
    // helper folds it into a generated group only when every group-level key
    // agrees, so the flag is never dropped or copied onto another group. (Since
    // v0.30.8 Qwen Code orders only the hooks inside the group that sets it;
    // other matching groups run at the same time.)
    const generatedHooks = canonicalToQwencodeHooks(config, logger);
    const merged = mergeGeneratedHookLists({
      // The reserved settings fields are not event arrays; they are added below.
      existingContent: eventsContent,
      generatedHooks,
      shape: "matcher-groups",
      preserveUnowned,
      previouslyOwned,
      logger,
    });
    const disabledList = resolveQwencodeDisabledList({
      authored: config.qwencode?.hooksDisabled,
      existing: existingDisabledList,
      generatedHooks,
      writtenHooks: merged.hooks,
      global,
      logger,
    });
    // With every hook switched off on purpose, the field changes nothing.
    const disableAllHooks = config.qwencode?.disableAllHooks;
    if (
      otherFields.enabled === false &&
      Object.keys(generatedHooks).length > 0 &&
      (disableAllHooks ?? existingDisableAllHooks) !== true
    ) {
      logger?.warn(
        `Kept "hooks.enabled": false already in settings.json: a Qwen Code version that still reads this undocumented field runs none of the generated hooks. Remove it from settings.json.`,
      );
    }
    // `generate` rewrites the whole `hooks` object, so the reserved settings
    // fields are written back into it explicitly (first, as Qwen Code's docs
    // place the disable list).
    const patch: Record<string, unknown> = {
      hooks: {
        ...otherFields,
        ...(disabledList !== undefined && { [QWENCODE_DISABLED_LIST_KEY]: disabledList.value }),
        ...merged.hooks,
      },
    };
    // Round-trip Qwen Code's top-level switch that disables every hook.
    if (typeof disableAllHooks === "boolean") {
      patch.disableAllHooks = disableAllHooks;
    }
    const fileContent = applySharedConfigPatch({
      fileKey: sharedConfigFileKey(paths),
      feature: "hooks",
      existingContent,
      patch,
      filePath,
    });
    return new QwencodeHooks({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent,
      ownedHookRefs: preserveUnowned ? merged.owned : undefined,
      validate,
    });
  }

  static override supportsPreserveUnowned(): boolean {
    return true;
  }

  toRulesyncHooks({ logger }: { logger?: Logger } = {}): RulesyncHooks {
    const settings: { hooks?: unknown; disableAllHooks?: unknown } = this.parseFileContentOrThrow({
      displayName: "Qwen Code",
      parse: (fileContent) => JSON.parse(blankBom(fileContent)),
    });
    const hooks = qwencodeHooksToCanonical({ qwencodeHooks: settings.hooks, logger });
    const hooksDisabled = readQwencodeDisabledList({
      value: isPlainObject(settings.hooks)
        ? lookupOwn({ record: settings.hooks, key: QWENCODE_DISABLED_LIST_KEY })
        : undefined,
      logger,
    });
    // Preserve the top-level `disableAllHooks` switch and the `hooks.disabled`
    // list under the qwencode namespace.
    const extraOverride = compact({
      disableAllHooks:
        typeof settings.disableAllHooks === "boolean" ? settings.disableAllHooks : undefined,
      hooksDisabled,
    });
    const canonical: HooksConfig = buildImportedHooksConfig({
      logger,
      hooks,
      overrideKey: "qwencode",
      ...(Object.keys(extraOverride).length > 0 && { extraOverride }),
    });
    return this.toRulesyncHooksDefault({
      fileContent: JSON.stringify(canonical, null, 2),
    });
  }
}
