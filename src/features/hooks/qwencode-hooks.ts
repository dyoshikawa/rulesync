import { join } from "node:path";

import { z } from "zod/mini";

import { QWENCODE_DIR, QWENCODE_SETTINGS_FILE_NAME } from "../../constants/qwencode-paths.js";
import type { HooksConfig } from "../../types/hooks.js";
import {
  QWENCODE_HOOK_EVENTS,
  QWENCODE_TO_CANONICAL_EVENT_NAMES,
  CANONICAL_TO_QWENCODE_EVENT_NAMES,
} from "../../types/hooks.js";
import { quoteForLog } from "../../utils/control-characters.js";
import { readFileContentOrNull } from "../../utils/file.js";
import type { Logger } from "../../utils/logger.js";
import { compact } from "../../utils/object.js";
import { lookupOwn } from "../../utils/own-lookup.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";
import { isStringArray } from "../../utils/type-guards.js";
import { applySharedConfigPatch, sharedConfigFileKey } from "../shared/shared-config-gateway.js";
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
      command: def.command,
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
      const key = def.matcher ?? "";
      const list = byMatcher.get(key);
      if (list) list.push(def);
      else byMatcher.set(key, [def]);
    }
    const entries: unknown[] = [];
    for (const [matcherKey, defs] of byMatcher) {
      const hooks = defs.map((def) => canonicalDefToQwencodeHook({ def, eventName, logger }));
      // A matcher group runs sequentially when any of its definitions opt in.
      // Qwen Code defaults to parallel execution, so only emit when true.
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
 * Uses `z.looseObject` so that unknown fields added by future Qwen Code
 * versions are accepted and silently ignored during import.
 */
const QwencodeHookEntrySchema = z.looseObject({
  type: z.optional(z.string()),
  command: z.optional(z.string()),
  // Exec-form argument list (Qwen Code v0.29.2, PR #18818). Read as `unknown`
  // so a malformed value is handled by `readQwencodeArgs` instead of failing
  // the whole matcher group.
  args: z.optional(z.unknown()),
  // Target URL for `http` hooks (the hook POSTs JSON to this URL).
  url: z.optional(z.string()),
  // A numeric string is accepted because Qwen Code honors one; see
  // `readQwencodeTimeout`.
  timeout: z.optional(z.union([z.number(), z.string()])),
  name: z.optional(z.string()),
  description: z.optional(z.string()),
  // Progress text shown while the hook runs (command and http hooks).
  statusMessage: z.optional(z.string()),
  // Command-hook fields (Qwen Code PR #2827): background execution, extra
  // subprocess env vars, and shell interpreter selection.
  async: z.optional(z.boolean()),
  env: z.optional(z.record(z.string(), z.string())),
  shell: z.optional(z.string()),
  // Http-hook fields (Qwen Code PR #2827): request headers, env-var allowlist
  // for `${VAR}` interpolation, and once-per-session execution.
  headers: z.optional(z.record(z.string(), z.string())),
  allowedEnvVars: z.optional(z.array(z.string())),
  once: z.optional(z.boolean()),
  // Prompt-hook fields (Qwen Code PR #3388): the LLM prompt body (required
  // upstream) and optional model override.
  prompt: z.optional(z.string()),
  model: z.optional(z.string()),
  // Command/http failure handling (Qwen Code v0.29.4) and the per-hook
  // permission-rule filter (v0.29.9). Read as `unknown` so a malformed value is
  // handled per hook instead of failing the whole matcher group.
  onFailure: z.optional(z.unknown()),
  if: z.optional(z.unknown()),
});

/**
 * A matcher group entry in a Qwen Code event array.
 * Each event maps to an array of these groups. The `sequential` flag (parallel
 * by default) makes the group's hooks run one after another.
 */
const QwencodeMatcherEntrySchema = z.looseObject({
  matcher: z.optional(z.string()),
  hooks: z.optional(z.array(QwencodeHookEntrySchema)),
  sequential: z.optional(z.boolean()),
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
  hook: z.infer<typeof QwencodeHookEntrySchema>;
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
  entry: z.infer<typeof QwencodeMatcherEntrySchema>;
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
    const eventName =
      lookupOwn({ record: QWENCODE_TO_CANONICAL_EVENT_NAMES, key: qwencodeEventName }) ??
      qwencodeEventName;
    if (!Array.isArray(matcherEntries)) continue;
    const defs: HooksConfig["hooks"][string] = [];
    for (const rawEntry of matcherEntries) {
      const parseResult = QwencodeMatcherEntrySchema.safeParse(rawEntry);
      if (!parseResult.success) continue;
      defs.push(...qwencodeMatcherEntryToCanonical({ entry: parseResult.data, eventName, logger }));
    }
    if (defs.length > 0) {
      canonical[eventName] = defs;
    }
  }
  return canonical;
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
    const config = rulesyncHooks.getJson();
    const previouslyOwned = preserveUnowned
      ? await readPreviouslyOwnedHooks({ outputRoot, relativeDirPath: paths.relativeDirPath })
      : undefined;
    // A preserved third-party group keeps its own `sequential` flag: the
    // helper folds it into a generated group only when every group-level key
    // agrees, so the flag is never dropped or copied onto another group. (Qwen
    // Code still runs a whole plan sequentially when any matching group sets
    // it.)
    const merged = mergeGeneratedHookLists({
      existingContent,
      generatedHooks: canonicalToQwencodeHooks(config, logger),
      shape: "matcher-groups",
      preserveUnowned,
      previouslyOwned,
      logger,
    });
    const patch: Record<string, unknown> = { hooks: merged.hooks };
    // Round-trip Qwen Code's top-level switch that disables every hook.
    const disableAllHooks = config.qwencode?.disableAllHooks;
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
      parse: (fileContent) => JSON.parse(fileContent),
    });
    const hooks = qwencodeHooksToCanonical({ qwencodeHooks: settings.hooks, logger });
    // Preserve the top-level `disableAllHooks` switch under the qwencode namespace.
    const canonical: HooksConfig = buildImportedHooksConfig({
      logger,
      hooks,
      overrideKey: "qwencode",
      ...(typeof settings.disableAllHooks === "boolean" && {
        extraOverride: { disableAllHooks: settings.disableAllHooks },
      }),
    });
    return this.toRulesyncHooksDefault({
      fileContent: JSON.stringify(canonical, null, 2),
    });
  }
}
