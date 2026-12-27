import { posix, win32 } from "node:path";

import {
  CONTROL_CHARS,
  type HookEvent,
  HookDefinitionSchema,
  type HookType,
  type HooksConfig,
  isHookEvent,
} from "../../types/hooks.js";
import type { Logger } from "../../utils/logger.js";
import { compact } from "../../utils/object.js";
import { lookupOwn } from "../../utils/own-lookup.js";
import { isPrototypePollutionKey } from "../../utils/prototype-pollution.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";
import { isPlainObject, isStringArray } from "../../utils/type-guards.js";
import { redactUrlForLog } from "../../utils/url-for-log.js";
import * as v from "../../utils/valibot.js";
import { anchorDotPaths, importProjectDirVariable } from "./hook-command-paths.js";
import { joinUnmatchableNameList } from "./hook-matcher-tool-names.js";

type ToolMatcherEntry = {
  matcher?: string;
  hooks?: Array<Record<string, unknown>>;
};

function isToolMatcherEntry(x: unknown): x is ToolMatcherEntry {
  if (x === null || typeof x !== "object") {
    return false;
  }
  if ("matcher" in x && typeof x.matcher !== "string") {
    return false;
  }
  if ("hooks" in x && !Array.isArray(x.hooks)) {
    return false;
  }
  return true;
}

export type ToolHooksConverterConfig = {
  supportedEvents: readonly HookEvent[];
  canonicalToToolEventNames: Record<string, string>;
  toolToCanonicalEventNames: Record<string, string>;
  projectDirVar: string;
  supportedHookTypes?: ReadonlySet<HookType>;
  /**
   * Per-event narrowing of {@link supportedHookTypes}, keyed by canonical event
   * name: a hook whose type is not in its event's set is skipped on generate
   * with a warning, because the tool would not run it on that event. Events
   * without an entry accept every supported type. Import is not filtered, so
   * whatever is on disk still round-trips.
   */
  eventHookTypes?: Readonly<Partial<Record<string, ReadonlySet<HookType>>>>;
  /**
   * Canonical events listed in {@link eventHookTypes} where the tool fails
   * closed on a hook type it cannot run (it blocks whatever the hook matches)
   * instead of ignoring it. Such a hook is still emitted, with a warning:
   * dropping it would turn a guard that blocks into no guard at all.
   */
  failClosedEventHookTypeEvents?: ReadonlySet<string>;
  /**
   * Extra tool-side `type` spellings accepted on import only, each mapped to
   * the canonical hook type it denotes (e.g. Bob's former `https` for the
   * canonical `http`). Generation never emits them, so a file written under an
   * older spelling still imports without losing its payload.
   */
  importedHookTypeAliases?: Readonly<Record<string, HookType>>;
  passthroughFields?: ReadonlyArray<"name" | "description">;
  /**
   * Per-hook boolean fields to carry through the round-trip, each mapping a
   * canonical {@link HookDefinitionSchema} boolean field to its tool-side field
   * name (which may differ — e.g. Junie's `blockOnError` ↔ canonical
   * `failClosed`). Only boolean values are emitted on export and imported back;
   * any other value is ignored so a malformed field can't leak through, except
   * a `failClosed`, which import keeps as written for the schema and `convert`
   * to refuse (see `importMalformedFailClosed`).
   */
  booleanPassthroughFields?: ReadonlyArray<{
    readonly canonical:
      | "failClosed"
      | "async"
      | "once"
      | "asyncRewake"
      | "continueOnBlock"
      | "enabled"
      | "strictJsonOutput"
      | "preserveRiskLevel"
      | "includeWorkspaceRoots";
    readonly tool: string;
    /** Emit only on `command` hooks, for a field the tool documents there only. */
    readonly commandOnly?: boolean;
    /**
     * Hook types the tool documents the field on, for a field wider than
     * `command` alone (Codex's `includeWorkspaceRoots` on `command` and
     * `mcp_tool`); unrestricted when absent.
     */
    readonly hookTypes?: ReadonlySet<HookType>;
    /**
     * Canonical events the tool honours the field on; unrestricted when absent.
     * On any other event the field is dropped in both directions, with a
     * warning for a value that would have changed what the hook does.
     */
    readonly events?: ReadonlySet<string>;
  }>;
  /**
   * Per-hook boolean fields a tool spells as a keyword rather than a boolean
   * (Goose's `on_failure: "block"` for the canonical `failClosed`). `true` is
   * emitted as `trueValue`; `false` and an absent field emit nothing, because
   * the tool's default is the `false` behavior (unless `writesFalseValue`). On import `trueValue` reads
   * back as `true`, `falseValue` (when given) as `false`, and any other value
   * is dropped with a warning. `events` lists the canonical events the tool
   * honours the field on: a `true` authored on another event is dropped with a
   * warning in both directions, since the tool would ignore it there.
   */
  keywordPassthroughFields?: ReadonlyArray<{
    readonly canonical: "failClosed";
    readonly tool: string;
    readonly trueValue: string;
    readonly falseValue?: string;
    /**
     * Emit `falseValue` for an explicit `false`, for a tool whose default is
     * not always the `false` behavior.
     */
    readonly writesFalseValue?: boolean;
    /** Emit only on `command` hooks, for a field the tool documents there only. */
    readonly commandOnly?: boolean;
    /**
     * Hook types the tool documents the field on, for a field wider than
     * `command` alone (Claude Code's `onFailure` on `command` and `http`);
     * unrestricted when absent.
     */
    readonly hookTypes?: ReadonlySet<HookType>;
    /** Canonical events the tool honours the field on; unrestricted when absent. */
    readonly events?: ReadonlySet<string>;
    /**
     * Canonical events the tool ignores the field on, for a field honoured
     * almost everywhere (the complement of `events`).
     */
    readonly ignoredEvents?: ReadonlySet<string>;
    /**
     * Boolean command-hook flags that make the tool ignore the field when set
     * to `true` (Claude Code's `onFailure` on background `async` /
     * `asyncRewake` command hooks). Checked on `command` hooks only: the flags
     * are command-only, so they are never emitted on another hook type and
     * cannot switch the field off there. Each name is read from the canonical
     * definition on export and from the tool hook on import, so it is meant
     * for flags the tool spells the same as the canonical field.
     */
    readonly ignoredWhenFlags?: ReadonlyArray<"async" | "asyncRewake">;
  }>;
  /**
   * Per-hook number fields to carry through the round-trip, each mapping a
   * canonical {@link HookDefinitionSchema} number field to its tool-side field
   * name. Only finite numbers are emitted on export and imported back, so a
   * `NaN`/`Infinity` (which JSON cannot represent) or a numeric string can't
   * leak into a config the tool would reject. Any narrower constraint (an
   * integer, a non-negative one) belongs on the canonical field's schema, which
   * is what an authored value is validated against.
   */
  numberPassthroughFields?: ReadonlyArray<{
    readonly canonical: "additionalContextLimit" | "maxTurns";
    readonly tool: string;
    /** Emit only on `command` hooks, for a field the tool documents there only. */
    readonly commandOnly?: boolean;
    /**
     * Hook types the tool documents the field on, for a field that belongs to
     * another hook type than `command` (Qoder's agent-hook `maxTurns`);
     * unrestricted when absent.
     */
    readonly hookTypes?: ReadonlySet<HookType>;
  }>;
  /**
   * Per-hook string fields to carry through the round-trip, each mapping a
   * canonical {@link HookDefinitionSchema} string field to its tool-side field
   * name. Only non-empty string values are emitted on export and imported back;
   * any other value is ignored so a malformed field can't leak through. Used
   * for tool-specific opaque strings such as Claude Code's `if` condition.
   */
  stringPassthroughFields?: ReadonlyArray<{
    readonly canonical:
      | "if"
      | "statusMessage"
      | "commandWindows"
      | "shell"
      | "rewakeMessage"
      | "rewakeSummary";
    readonly tool: string;
    /** Emit only on `command` hooks, for a field the tool documents there only. */
    readonly commandOnly?: boolean;
    /**
     * The length the tool caps the value at (Qoder truncates `rewakeSummary`
     * to 300 characters). A longer value is still emitted, with a warning that
     * the tool will shorten it. The raw string length is measured by default;
     * with {@link collapseWhitespaceForLength} set, the normalized length is
     * measured instead.
     */
    readonly maxLength?: number;
    /**
     * Measure {@link maxLength} after collapsing every whitespace run to one
     * space and trimming, the way the tool normalizes the value before capping
     * it; the original value is still emitted. Whitespace is JavaScript's `\s`
     * (Unicode whitespace included), matching Qoder CLI's own
     * `value.replace(/\s+/g, " ").trim().slice(0, 300)` for `rewakeSummary`.
     */
    readonly collapseWhitespaceForLength?: boolean;
    /**
     * A boolean command-hook flag the tool reads the field only alongside
     * (Qoder's `rewakeMessage` / `rewakeSummary` apply to `asyncRewake` hooks
     * only). A value on a hook without the flag set to `true` is still
     * emitted, with a warning that the tool will ignore it. The flag is read
     * from the canonical definition, so it must share the canonical name.
     */
    readonly onlyWithFlag?: "asyncRewake";
  }>;
  /**
   * Per-hook string-array fields to carry through the round-trip. Only arrays
   * whose entries are all strings are emitted and imported, so a malformed
   * value cannot leak into a config the tool would reject.
   */
  /**
   * Canonical fields that *restrict* when a hook runs and that the tool
   * refuses to honour: it skips a handler carrying one rather than run it
   * unconditionally. On export, a definition carrying a non-empty value for
   * one of them is skipped with a warning, so the generated config holds
   * neither a handler the tool will not load nor a widened one that fires on
   * every call its matcher selects. Import is unaffected: list the field in
   * {@link stringPassthroughFields} too to keep it on an imported hook.
   */
  skippedWhenFields?: ReadonlyArray<"if">;
  arrayPassthroughFields?: ReadonlyArray<{
    readonly canonical: "args" | "tools";
    readonly tool: string;
    /** Emit only on `command` hooks, for a field the tool documents there only. */
    readonly commandOnly?: boolean;
    /**
     * Hook types the tool documents the field on, for a field that belongs to
     * another hook type than `command` (Qoder's agent-hook `tools`);
     * unrestricted when absent.
     */
    readonly hookTypes?: ReadonlySet<HookType>;
  }>;
  /**
   * Per-hook string-map fields to carry through the round-trip. Only plain
   * objects whose values are all strings are emitted and imported, and both
   * directions refuse a key that is empty or holds `=`, and a key or value
   * carrying a newline, carriage return or NUL: these maps become process
   * environment variables, where such a character is a variable-spoofing shape
   * rather than data.
   */
  recordPassthroughFields?: ReadonlyArray<{
    readonly canonical: "env";
    readonly tool: string;
    /** Emit only on `command` hooks, for a field the tool documents there only. */
    readonly commandOnly?: boolean;
  }>;
  /**
   * Per-hook object fields to carry through the round-trip, each mapping a
   * canonical {@link HookDefinitionSchema} object field to its tool-side field
   * name. Only plain objects are emitted; import additionally checks the value
   * against the canonical field's own schema, so a hand-written object missing
   * a required key (Cortex Code's `source.source`) cannot land in a
   * `.rulesync/hooks.*` that fails validation on the next run.
   */
  objectPassthroughFields?: ReadonlyArray<{
    readonly canonical: "source";
    readonly tool: string;
    /** Emit only on `command` hooks, for a field the tool documents there only. */
    readonly commandOnly?: boolean;
  }>;
  /**
   * Fields that live on the *matcher group* rather than on a hook. They are
   * stored per definition canonically (the canonical model is a flat list), so
   * export reads the first definition of the group that carries one and import
   * puts it back on every definition of that group.
   */
  groupPassthroughFields?: ReadonlyArray<{
    readonly canonical: "metadata" | "commandRegex" | "loop_limit" | "id" | "when";
    readonly tool: string;
    /**
     * The value shape the tool documents. Anything else is ignored in both
     * directions, so an object never reaches a canonical string field (or the
     * reverse) and fails validation later. Defaults to `"object"`.
     */
    readonly valueType?: "object" | "string" | "number";
    /**
     * Canonical events the field is documented on. Elsewhere it is dropped
     * with a warning on generate and ignored on import. Defaults to every
     * event.
     */
    readonly events?: ReadonlySet<string>;
    /**
     * When set, definitions carrying different values are split into separate
     * matcher entries instead of sharing the group's first value. Set it for a
     * field that *restricts* when a hook runs — inheriting a neighboring hook's filter
     * would otherwise stop a hook from firing at all — and leave it off for an
     * additive payload, where sharing only widens what a hook receives.
     */
    readonly subdividesGroup?: boolean;
    /**
     * What import does with a group whose value is present but unusable.
     * `"skip-group"` (the default) skips the group's hooks, as a filter must:
     * importing them without it would widen when they fire. `"drop-field"`
     * imports the hooks without the value and warns, for a field the tool
     * defaults when it is missing (e.g. TRAE's `loop_limit`).
     */
    readonly onInvalidImport?: "skip-group" | "drop-field";
  }>;
  /**
   * When true, commands are emitted as written: `projectDirVar` is only
   * stripped on import, never added on generate. For a tool that runs hooks
   * from the project root, where anchoring adds nothing and a quoted
   * `"$VAR"` prefix would break under a non-POSIX shell.
   */
  stripsProjectDirVarOnImportOnly?: boolean;
  /**
   * Matcher-group booleans the tool reads (Qoder). Both default to `false`
   * upstream, so only `true` is written.
   *
   * - `sequential`: the group's synchronous hooks run in order instead of in
   *   parallel. Import copies it onto every definition of the group (the
   *   canonical per-definition `sequential`); generate writes it on a group
   *   when any of its definitions asks for it, as the Qwen Code and Tabnine
   *   adapters do.
   * - `async`: the group's hooks run in the background, and a `command`
   *   hook's own `async` overrides the group's. Import resolves each hook's
   *   effective value into the canonical per-hook `async`. Generate keeps
   *   writing a command hook's `async` on the hook, and puts the non-command
   *   hooks that ask for it (which have no per-hook `async`) into a group of
   *   their own with `async: true`, so no other hook is moved to the
   *   background with them.
   */
  matcherGroupFlags?: {
    readonly sequential?: boolean;
    readonly async?: boolean;
  };
  /**
   * Further project directory variables the tool documents as aliases of
   * `projectDirVar` (e.g. TRAE's `$CLAUDE_PROJECT_DIR`). They are stripped on
   * import like `projectDirVar` and never emitted.
   */
  importedProjectDirVarAliases?: readonly string[];
  /**
   * When true, generate writes `projectDirVar` as `${VAR:?}`, so a POSIX shell
   * stops with an error instead of running a path under `/` when the tool
   * leaves the variable empty or unset (e.g. a Devin CLI older than the
   * release that sets `DEVIN_PLUGIN_ROOT`). Import accepts both spellings;
   * for other tools a hand-written `${VAR:?}` is imported as written.
   */
  failsClosedOnEmptyProjectDirVar?: boolean;
  /**
   * When true, only dot-relative commands (e.g. ./script.sh, ../script.sh, .rulesync/hooks/x.sh)
   * are prefixed with projectDirVar. Bare executable commands like `npx prettier ...` are left intact.
   */
  prefixDotRelativeCommandsOnly?: boolean;
  /**
   * When true, an exec-form hook (`args` present) keeps its `command` as
   * written. For a tool that spawns the exec form with no shell and no
   * variable expansion (fx), where a `${VAR}` placeholder would stay literal
   * and the hook would fail to start.
   */
  leavesExecFormCommandsVerbatim?: boolean;
  /**
   * When true, prompt/agent hooks emit the canonical `model` field. Only tools
   * that document a per-hook model selector (Claude Code) should opt in —
   * other prompt-capable tools (Factory Droid, Devin) do not document the
   * field, so it must not leak into their generated configs.
   */
  emitsPromptModel?: boolean;
  /**
   * Events that do not support the `matcher` field. Any matcher defined on these events
   * will be silently dropped with a warning during export.
   */
  noMatcherEvents?: ReadonlySet<string>;
  /**
   * When true, an imported matcher group whose `matcher` is a list of strings
   * is read as the regex alternation of its items (`["a", "b"]` → `"a|b"`),
   * with a warning, instead of being skipped. Set it for a tool that accepts a
   * list matcher meaning "any of these" next to its regex string form. Import
   * only: generation always writes the string form.
   */
  importsListMatcher?: boolean;
  /**
   * When true, the canonical catch-all matcher `"*"` is exported as *no*
   * matcher instead of verbatim. Set it for a tool that compiles `matcher` as a
   * regular expression (where `"*"` is a syntax error) and treats an absent
   * matcher as match-all — emitting `"*"` there produces a rule the tool
   * refuses to compile and drops. Tools that generate code from the matcher
   * rewrite `"*"` to `".*"` in their own generators instead.
   */
  wildcardMatcherMeansAll?: boolean;
  /**
   * Set it for a tool that reads a list of names with a comma or a spaced `|`
   * (`Edit, Write`) as a regular expression, so the hook would never run. Such
   * a list is exported as `Edit|Write`, before `matcherTranslation`; every
   * other matcher is left byte for byte. See {@link joinUnmatchableNameList}.
   */
  joinsUnmatchableNameLists?: boolean;
  /**
   * Rewrites the tool names inside a `matcher` for a tool whose runtime tool
   * names differ from the canonical (Claude Code) spelling. `toTool` runs on
   * generate, after the `wildcardMatcherMeansAll` normalization and only on
   * events that keep their matcher, and may warn about names it cannot
   * translate; `toCanonical` runs on import and gets the canonical event the
   * matcher belongs to, and may warn about a matcher it cannot read the way
   * the tool does. Hooks whose matchers translate to the same tool matcher
   * share one group.
   */
  matcherTranslation?: {
    toTool: (args: {
      matcher: string;
      eventName: string;
      warn: (message: string) => void;
    }) => string;
    toCanonical: (
      matcher: string,
      context: { eventName: string; warn?: (message: string) => void },
    ) => string;
  };
  /**
   * The unit of the tool's per-hook `timeout` field. The canonical `timeout` is
   * seconds (docs/reference/file-formats.md), so `"milliseconds"` multiplies by
   * 1000 on generate and divides on import; the default forwards the value
   * verbatim.
   */
  timeoutUnit?: "seconds" | "milliseconds";
};

/**
 * Convert a canonical `timeout` (seconds) into the tool's unit.
 */
function emitTimeout({
  timeout,
  converterConfig,
}: {
  timeout: number;
  converterConfig: ToolHooksConverterConfig;
}): number {
  // A non-finite value is forwarded as-is (JSON writes it as null) rather
  // than rounded into another non-finite value, matching the Tabnine converter.
  return converterConfig.timeoutUnit === "milliseconds" && Number.isFinite(timeout)
    ? Math.round(timeout * 1000)
    : timeout;
}

/**
 * Convert a tool `timeout` back into the canonical unit (seconds).
 */
function importTimeout({
  timeout,
  converterConfig,
}: {
  timeout: number;
  converterConfig: ToolHooksConverterConfig;
}): number {
  return converterConfig.timeoutUnit === "milliseconds" && Number.isFinite(timeout)
    ? timeout / 1000
    : timeout;
}

/**
 * Rewrite the keys of a tool override block that spell a supported event the
 * tool's own way (`PreToolUse`) to the canonical name (`preToolUse`), so the
 * event's rules (its matcher support, the hook types and the fields the tool
 * honours on it, such as `failClosed`) apply to them, and such a key replaces
 * the shared event like a canonical key does. When a block holds both
 * spellings, their hooks are concatenated, the canonical spelling first, and
 * `onCollision` is called: as two separate keys, one would silently replace
 * the other. A key generate would write under another native name, or one with
 * no supported canonical event, is left as it is.
 *
 * The hooks processor applies the same rewrite (see `converterCapabilities`),
 * so its warnings see the events the converter emits.
 */
export function canonicalizeOverrideEventNames<T>({
  overrideHooks,
  converterConfig,
  onCollision,
}: {
  overrideHooks: Readonly<Record<string, T>>;
  converterConfig: Pick<
    ToolHooksConverterConfig,
    "supportedEvents" | "canonicalToToolEventNames" | "toolToCanonicalEventNames"
  >;
  onCollision?: (names: { nativeEvent: string; canonicalEvent: string }) => void;
}): Record<string, T> {
  const supported: ReadonlySet<string> = new Set(converterConfig.supportedEvents);
  const canonicalNameOf = (key: string): string => {
    const canonical = lookupOwn({ record: converterConfig.toolToCanonicalEventNames, key });
    return canonical !== undefined &&
      supported.has(canonical) &&
      lookupOwn({ record: converterConfig.canonicalToToolEventNames, key: canonical }) === key
      ? canonical
      : key;
  };
  const result: Record<string, T> = {};
  for (const [key, defs] of Object.entries(overrideHooks)) {
    if (isPrototypePollutionKey(key)) continue;
    const canonical = canonicalNameOf(key);
    if (canonical === key || !Object.hasOwn(overrideHooks, canonical)) {
      if (!Object.hasOwn(result, canonical)) result[canonical] = defs;
      continue;
    }
    onCollision?.({ nativeEvent: key, canonicalEvent: canonical });
    const canonicalDefs = overrideHooks[canonical];
    if (Array.isArray(canonicalDefs) && Array.isArray(defs)) {
      result[canonical] = [...canonicalDefs, ...defs] as T;
    }
  }
  return result;
}

/**
 * Whether an override key is the canonical name of an event this tool does not
 * have (`queryEnd` under `claudecode.hooks`). Unlike a native name Rulesync
 * does not know, which is written as it is, the tool reads no event by such a
 * name, so generate drops it and the hooks processor reports it.
 */
export function isUnsupportedCanonicalOverrideEvent({
  eventName,
  supportedEvents,
  toolToCanonicalEventNames,
}: {
  eventName: string;
  supportedEvents: ReadonlySet<string>;
  toolToCanonicalEventNames: Readonly<Record<string, string>>;
}): boolean {
  return (
    isHookEvent(eventName) &&
    !supportedEvents.has(eventName) &&
    !Object.hasOwn(toolToCanonicalEventNames, eventName)
  );
}

/**
 * Filter the shared canonical hooks to the supported events and merge tool
 * overrides on top, with their keys read as {@link canonicalizeOverrideEventNames}
 * and {@link isUnsupportedCanonicalOverrideEvent} describe.
 */
function buildEffectiveHooks({
  config,
  toolOverrideHooks,
  converterConfig,
  warn,
}: {
  config: HooksConfig;
  toolOverrideHooks: HooksConfig["hooks"] | undefined;
  converterConfig: ToolHooksConverterConfig;
  warn: (message: string) => void;
}): {
  effectiveHooks: HooksConfig["hooks"];
  /** The shared definitions an override key replaced, by event. */
  replacedHooks: HooksConfig["hooks"];
} {
  const supported: Set<string> = new Set(converterConfig.supportedEvents);
  const sharedHooks: HooksConfig["hooks"] = {};
  for (const [event, defs] of Object.entries(config.hooks)) {
    if (supported.has(event)) {
      sharedHooks[event] = defs;
    }
  }
  const overrides = canonicalizeOverrideEventNames({
    overrideHooks: toolOverrideHooks ?? {},
    converterConfig,
    onCollision: ({ nativeEvent, canonicalEvent }) =>
      warn(
        `The tool's hooks override block holds both "${canonicalEvent}" and "${nativeEvent}", ` +
          `which are the same event: the hooks of both are written, those of "${canonicalEvent}" ` +
          `first. Keep only one of the keys.`,
      ),
  });
  const { toolToCanonicalEventNames } = converterConfig;
  const effectiveHooks = { ...sharedHooks };
  const replacedHooks: HooksConfig["hooks"] = {};
  for (const [eventName, defs] of Object.entries(overrides)) {
    if (
      isUnsupportedCanonicalOverrideEvent({
        eventName,
        supportedEvents: supported,
        toolToCanonicalEventNames,
      })
    ) {
      continue;
    }
    effectiveHooks[eventName] = defs;
    const shared = lookupOwn({ record: sharedHooks, key: eventName });
    if (shared !== undefined) replacedHooks[eventName] = shared;
  }
  return { effectiveHooks, replacedHooks };
}

/**
 * Warn about the events an override leaves without any hook (an empty list, or
 * hooks this tool cannot take) although the shared block has some the tool
 * could run: an override replaces the shared event, so a guard is lost there.
 */
function warnOnEmptiedEvents({
  replacedHooks,
  toolHooks,
  converterConfig,
  warn,
}: {
  replacedHooks: HooksConfig["hooks"];
  toolHooks: Record<string, unknown[]>;
  converterConfig: ToolHooksConverterConfig;
  warn: (message: string) => void;
}): void {
  const emptied = Object.entries(replacedHooks)
    .filter(
      ([eventName, defs]) =>
        !Object.hasOwn(toolHooks, toToolEventName({ eventName, converterConfig })) &&
        defs.some((def) =>
          isEmittableDefinition({
            def,
            hookType: def.type ?? "command",
            eventName,
            converterConfig,
          }),
        ),
    )
    .map(([eventName]) => `"${eventName}"`);
  if (emptied.length === 0) return;
  warn(
    `The tool's hooks override block replaces the shared hooks on ${emptied.join(", ")} and leaves no hook there, so none of the shared ones run for this tool.`,
  );
}

/**
 * Whether a definition needs its matcher group's `async` (see
 * {@link ToolHooksConverterConfig.matcherGroupFlags}): a non-command hook that
 * asks for `async`, which only the group can express.
 */
function isGroupAsyncDefinition({
  def,
  converterConfig,
}: {
  def: HooksConfig["hooks"][string][number];
  converterConfig: ToolHooksConverterConfig;
}): boolean {
  return (
    converterConfig.matcherGroupFlags?.async === true &&
    (def.type ?? "command") !== "command" &&
    def.async === true
  );
}

/**
 * The matcher-group booleans to write on a group of the given (emitted)
 * definitions; see {@link ToolHooksConverterConfig.matcherGroupFlags}.
 */
function emitMatcherGroupFlags({
  defs,
  converterConfig,
}: {
  defs: HooksConfig["hooks"][string];
  converterConfig: ToolHooksConverterConfig;
}): { sequential?: true; async?: true } {
  const flags = converterConfig.matcherGroupFlags;
  return {
    ...(flags?.sequential === true &&
      defs.some((def) => def.sequential === true) && { sequential: true }),
    // Grouping keeps such definitions apart from the rest, so the whole group
    // asked for it.
    ...(defs.some((def) => isGroupAsyncDefinition({ def, converterConfig })) && { async: true }),
  };
}

/**
 * The canonical fields a definition takes from its tool matcher group's
 * booleans; see {@link ToolHooksConverterConfig.matcherGroupFlags}. A value
 * other than a boolean is dropped with a warning.
 */
function importMatcherGroupFlags({
  rawEntry,
  h,
  hookType,
  eventName,
  converterConfig,
  warn,
}: {
  rawEntry: ToolMatcherEntry;
  h: Record<string, unknown>;
  hookType: HookType;
  eventName: string;
  converterConfig: ToolHooksConverterConfig;
  warn?: (message: string) => void;
}): { sequential?: true; async?: true } {
  const flags = converterConfig.matcherGroupFlags;
  if (flags === undefined) {
    return {};
  }
  const entry = rawEntry as unknown as Record<string, unknown>;
  const read = (key: "sequential" | "async"): boolean => {
    const value = entry[key];
    if (value !== undefined && typeof value !== "boolean") {
      warn?.(
        `Dropping the unusable "${key}" (${quoteValueForWarning(value)}) of a "${eventName}" ` +
          `matcher group while importing; it must be a boolean.`,
      );
    }
    return value === true;
  };
  // A command hook's own `async` overrides the group's, so only a command hook
  // without a boolean of its own inherits it.
  const inheritsAsync = hookType !== "command" || typeof h.async !== "boolean";
  return {
    ...(flags.sequential === true && read("sequential") && { sequential: true }),
    ...(flags.async === true && read("async") && inheritsAsync && { async: true }),
  };
}

/**
 * Group a list of hook definitions by their `matcher` (empty string when
 * absent), preserving insertion order of both keys and grouped definitions.
 * Definitions that disagree on a `subdividesGroup` passthrough field are split
 * into separate groups, so a restricting field is never inherited by a hook
 * that did not ask for it.
 */
function groupDefinitionsByMatcher({
  definitions,
  eventName,
  converterConfig,
  warn,
}: {
  definitions: HooksConfig["hooks"][string];
  eventName: string;
  converterConfig: ToolHooksConverterConfig;
  warn: (message: string) => void;
}): Map<string, { matcher: string; defs: HooksConfig["hooks"][string] }> {
  const subdividingFields = (converterConfig.groupPassthroughFields ?? []).filter(
    ({ subdividesGroup }) => subdividesGroup,
  );
  const byMatcher = new Map<string, { matcher: string; defs: HooksConfig["hooks"][string] }>();
  // Translated once per distinct matcher, so hooks sharing one do not repeat
  // its warning.
  const translatedMatchers = new Map<string, string>();
  for (const def of definitions) {
    const rawMatcher = def.matcher ?? "";
    // Normalized here rather than at emission so a `"*"` group and an
    // already-matcher-less group collapse into one entry instead of producing
    // two indistinguishable entries for the same event.
    const listedMatcher = converterConfig.joinsUnmatchableNameLists
      ? joinUnmatchableNameList({ matcher: rawMatcher, eventName })
      : rawMatcher;
    const normalizedMatcher =
      converterConfig.wildcardMatcherMeansAll && listedMatcher === "*" ? "" : listedMatcher;
    // Translated before keying, so `Bash` and an override's `bash` share a
    // group. A matcher-less event drops the matcher anyway (with its own
    // warning), so it is not translated there.
    const translation = converterConfig.matcherTranslation;
    let matcher = normalizedMatcher;
    if (translation && normalizedMatcher && !converterConfig.noMatcherEvents?.has(eventName)) {
      matcher =
        translatedMatchers.get(normalizedMatcher) ??
        translation.toTool({ matcher: normalizedMatcher, eventName, warn });
      translatedMatchers.set(normalizedMatcher, matcher);
    }
    const key = [
      matcher,
      // A value the tool cannot express is never emitted, so keying on it would
      // split a group into entries that come out identical. NUL separates the
      // parts because no emitted value may contain one.
      ...subdividingFields.map(({ canonical, valueType, events }) => {
        const value = def[canonical];
        return isGroupFieldOnEvent(events, eventName) && isGroupPassthroughValue(value, valueType)
          ? stableJson(value)
          : "";
      }),
      isGroupAsyncDefinition({ def, converterConfig }) ? "async" : "",
    ].join("\u0000");
    const group = byMatcher.get(key);
    if (group) group.defs.push(def);
    else byMatcher.set(key, { matcher, defs: [def] });
  }
  return byMatcher;
}

/**
 * The project directory variable as generate writes it into a shell command:
 * `$DEVIN_PLUGIN_ROOT` -> `${DEVIN_PLUGIN_ROOT:?}` for a tool that opts into
 * {@link ToolHooksConverterConfig.failsClosedOnEmptyProjectDirVar}.
 */
function emittedProjectDirVar(converterConfig: ToolHooksConverterConfig): string {
  const { projectDirVar } = converterConfig;
  return converterConfig.failsClosedOnEmptyProjectDirVar
    ? `\${${projectDirVar.replace(/^\$/, "")}:?}`
    : projectDirVar;
}

/** `$CLAUDE_PROJECT_DIR` -> `${CLAUDE_PROJECT_DIR}`, the form the tool substitutes. */
function bracePlaceholder(projectDirVar: string): string {
  return `\${${projectDirVar.replace(/^\$/, "")}}`;
}

function stripSurroundingQuotes(value: string): string {
  return value.replace(/^(["'])(.*)\1$/, "$2").replace(/^["']/, "");
}

/**
 * Whether a hook is in the exec form, `args` being *present* — an empty array
 * selects it too, and the docs' own example uses `"args": []`. Only checked
 * for tools that actually emit `args`; for the rest `command` stays a shell
 * string.
 */
function isExecFormHook({
  args,
  converterConfig,
}: {
  args: unknown;
  converterConfig: ToolHooksConverterConfig;
}): boolean {
  const emitsArgs =
    converterConfig.arrayPassthroughFields?.some(({ canonical }) => canonical === "args") ?? false;
  return emitsArgs && Array.isArray(args);
}

/**
 * Whether a hook's command runs in a POSIX shell. The shell-word scanner in
 * `hook-command-paths.ts` assumes sh syntax, so a `powershell` hook keeps
 * only the leading-word handling it had before that scanner existed. Only a
 * tool that emits the `shell` field runs a hook in PowerShell; any other tool
 * runs it in its own shell whatever the canonical `shell` says.
 */
function runsInPosixShell({
  shell,
  converterConfig,
}: {
  shell: unknown;
  converterConfig: ToolHooksConverterConfig;
}): boolean {
  const emitsShell =
    converterConfig.stringPassthroughFields?.some(({ canonical }) => canonical === "shell") ??
    false;
  return !emitsShell || shell !== "powershell";
}

/**
 * Whether generate writes the hook's `command` exactly as authored: always for
 * a tool that only strips its project directory variable on import, and for
 * the exec form of a tool that spawns it with no variable expansion.
 */
function keepsCommandVerbatim({
  def,
  converterConfig,
}: {
  def: HooksConfig["hooks"][string][number];
  converterConfig: ToolHooksConverterConfig;
}): boolean {
  if (converterConfig.stripsProjectDirVarOnImportOnly) return true;
  return (
    (converterConfig.leavesExecFormCommandsVerbatim ?? false) &&
    isExecFormHook({ args: def.args, converterConfig })
  );
}

/**
 * Apply the optional project directory variable prefix to a command string.
 */
function applyCommandPrefix({
  def,
  converterConfig,
}: {
  def: HooksConfig["hooks"][string][number];
  converterConfig: ToolHooksConverterConfig;
}): unknown {
  if (keepsCommandVerbatim({ def, converterConfig })) {
    return def.command;
  }
  const commandText = def.command;
  const trimmedCommand = typeof commandText === "string" ? commandText.trimStart() : undefined;
  const unquotedCommand = trimmedCommand?.replace(/^["']/, "");
  // A lone `.` is the `source` builtin (`. ./env.sh`), not a path.
  const isDotRelativeCommand =
    typeof unquotedCommand === "string" && /^\.(?!\s|$)/.test(unquotedCommand);
  const isAbsoluteCommand =
    typeof unquotedCommand === "string" &&
    (posix.isAbsolute(unquotedCommand) ||
      win32.isAbsolute(unquotedCommand) ||
      unquotedCommand.startsWith("~/"));
  const isExecForm = isExecFormHook({ args: def.args, converterConfig });
  const startsWithVariable = unquotedCommand?.startsWith("$") ?? false;
  const shouldPrefix =
    converterConfig.projectDirVar !== "" &&
    typeof trimmedCommand === "string" &&
    !startsWithVariable &&
    !isAbsoluteCommand &&
    (!converterConfig.prefixDotRelativeCommandsOnly || isDotRelativeCommand);

  // A later `./` path that names a file the command runs (a script runner's
  // script argument, the next command in a chain) is anchored too, so a hook
  // imported with the variable there keeps it. The exec form has no shell to
  // split words, and a command led by a variable is passed through untouched.
  const anchorInline = (command: string): string =>
    isExecForm ||
    converterConfig.projectDirVar === "" ||
    startsWithVariable ||
    !runsInPosixShell({ shell: def.shell, converterConfig })
      ? command
      : anchorDotPaths({ command, projectDirVar: emittedProjectDirVar(converterConfig) });

  // Only the variable itself is quoted (not the whole command) so a project path
  // containing a space can't be word-split by the shell, while any trailing
  // arguments after the script path stay outside the quotes and still split normally.
  if (!shouldPrefix || typeof trimmedCommand !== "string") {
    return typeof def.command === "string" ? anchorInline(def.command) : def.command;
  }

  // Keep a leading quote around paths containing spaces, but remove `./`
  // inside it so the quoted project root and quoted relative path concatenate
  // into one shell word: "$PROJECT_DIR"/"scripts/my hook.sh".
  const relativeCommand = trimmedCommand.replace(/^(["'])\.\//, "$1").replace(/^\.\//, "");
  if (isExecForm) {
    // No shell here, so the quotes would become part of the file name. The
    // braced placeholder is what the tool substitutes itself, and it needs no
    // quoting because each argument is passed through verbatim.
    return `${bracePlaceholder(converterConfig.projectDirVar)}/${stripSurroundingQuotes(relativeCommand)}`;
  }
  return anchorInline(`"${emittedProjectDirVar(converterConfig)}"/${relativeCommand}`);
}

/**
 * The shape every per-hook passthrough registration shares. The six kinds
 * differ only in which canonical field names they accept and in the predicate
 * that decides whether a value is expressible, so both directions are
 * implemented once and parameterized by that predicate.
 */
type PassthroughFieldSpec = {
  readonly canonical: string;
  readonly tool: string;
  readonly commandOnly?: boolean;
  readonly hookTypes?: ReadonlySet<HookType>;
  readonly maxLength?: number;
  readonly collapseWhitespaceForLength?: boolean;
  readonly onlyWithFlag?: "asyncRewake";
  readonly events?: ReadonlySet<string>;
};

/** Whether a field restricted to some events applies on this one. */
function isEventApplicable({
  events,
  eventName,
}: {
  events: ReadonlySet<string> | undefined;
  eventName: string;
}): boolean {
  return events === undefined || events.has(eventName);
}

/** Quote and comma-join a set of names (events, hook types) for a warning. */
function describeEvents(names: ReadonlySet<string>): string {
  return [...names].map((name) => `"${name}"`).join(", ");
}

const COMMAND_HOOK_TYPES: ReadonlySet<HookType> = new Set(["command"]);

/**
 * The hook types a field is documented on, or `undefined` when unrestricted.
 * `commandOnly` is shorthand for `command` alone.
 */
function documentedHookTypes({
  commandOnly,
  hookTypes,
}: {
  commandOnly?: boolean;
  hookTypes?: ReadonlySet<HookType>;
}): ReadonlySet<HookType> | undefined {
  return commandOnly === true ? COMMAND_HOOK_TYPES : hookTypes;
}

/** Quote the hook types a restricted field is documented on, for a warning. */
function describeDocumentedHookTypes(spec: {
  commandOnly?: boolean;
  hookTypes?: ReadonlySet<HookType>;
}): string {
  return describeEvents(documentedHookTypes(spec) ?? COMMAND_HOOK_TYPES);
}

/**
 * Whether a field registered for some hook types only (`command` hooks, or
 * the listed `hookTypes`) applies to this hook. Applied on both export and
 * import: a value imported into a canonical field the exporter would then
 * drop is silently deleted on the next generate.
 */
function isFieldApplicable({
  commandOnly,
  hookTypes,
  hookType,
}: {
  commandOnly: boolean | undefined;
  hookTypes?: ReadonlySet<HookType>;
  hookType: HookType;
}): boolean {
  return documentedHookTypes({ commandOnly, hookTypes })?.has(hookType) ?? true;
}

/**
 * Decides whether a value can be carried through for the field it is
 * registered on. It receives the canonical field name too, so a kind can layer
 * a per-field rule (e.g. the canonical schema's own constraints) on top of the
 * shape check every field of that kind shares.
 */
type PassthroughValidator = (args: { value: unknown; canonical: string }) => boolean;

/**
 * Emit the configured passthrough fields on the tool side, mapping each
 * canonical field name to its (possibly renamed) tool field name. Only values
 * accepted by `isValid` are carried through, so a malformed field can't leak
 * into a config the tool would reject.
 *
 * A field the tool documents on `command` hooks only is dropped when authored
 * on another hook type. That is a value the user hand-wrote in
 * `.rulesync/hooks.*` and the canonical schema does not cross-validate it
 * against the hook's type, so it is warned about rather than deleted in
 * silence — the mirror of the import side.
 */
function emitPassthroughFields<TValue>({
  def,
  hookType,
  eventName,
  fields,
  isValid,
  warn,
}: {
  def: HooksConfig["hooks"][string][number];
  hookType: HookType;
  eventName: string;
  fields: readonly PassthroughFieldSpec[];
  isValid: PassthroughValidator;
  warn?: (message: string) => void;
}): Record<string, TValue> {
  for (const {
    canonical,
    tool,
    commandOnly,
    hookTypes,
    maxLength,
    collapseWhitespaceForLength,
    onlyWithFlag,
    events,
  } of fields) {
    const value = def[canonical];
    if (value === undefined) {
      continue;
    }
    if (!isFieldApplicable({ commandOnly, hookTypes, hookType })) {
      warn?.(
        `Dropping "${canonical}" from a "${hookType}" hook on "${eventName}": this tool documents ` +
          `"${tool}" on ${describeDocumentedHookTypes({ commandOnly, hookTypes })} hooks only, ` +
          `so it is not generated.`,
      );
      continue;
    }
    if (events !== undefined && !isEventApplicable({ events, eventName })) {
      // A `false` there is the tool's own default, so omitting it changes
      // nothing and needs no warning.
      if (value !== false) {
        warn?.(
          `Dropping "${canonical}" from a "${hookType}" hook on "${eventName}": this tool honours ` +
            `"${tool}" on ${describeEvents(events)} only, so it is not generated.`,
        );
      }
      continue;
    }
    if (!isValid({ value, canonical })) {
      // The canonical schema is looser than some tool fields (it lets an `env`
      // key hold `=`, which a tool would rebuild into a different variable),
      // so an authored value can be valid and still unusable here.
      warn?.(
        `Dropping "${canonical}" from a "${hookType}" hook on "${eventName}": ` +
          `${quoteValueForWarning(value)} is not a value this tool can express as "${tool}".`,
      );
      continue;
    }
    if (onlyWithFlag !== undefined && def[onlyWithFlag] !== true) {
      warn?.(
        `"${canonical}" on a "${hookType}" hook on "${eventName}" has no effect without ` +
          `"${onlyWithFlag}": true; this tool reads "${tool}" only on "${onlyWithFlag}" hooks.`,
      );
    }
    if (maxLength !== undefined && typeof value === "string") {
      const length = collapseWhitespaceForLength
        ? value.replace(/\s+/g, " ").trim().length
        : value.length;
      if (length > maxLength) {
        const measured = collapseWhitespaceForLength ? " after collapsing whitespace" : "";
        warn?.(
          `"${canonical}" on a "${hookType}" hook on "${eventName}" is ${length} characters long${measured}; ` +
            `this tool caps "${tool}" at ${maxLength} characters and will shorten it.`,
        );
      }
    }
  }
  return Object.fromEntries(
    fields
      .filter(
        ({ canonical, commandOnly, hookTypes, events }) =>
          isFieldApplicable({ commandOnly, hookTypes, hookType }) &&
          isEventApplicable({ events, eventName }) &&
          isValid({ value: def[canonical], canonical }),
      )
      .map(({ canonical, tool }) => [tool, def[canonical] as TValue]),
  );
}

/**
 * Import the configured passthrough fields back into canonical fields,
 * reversing {@link emitPassthroughFields}. A field the tool documents on
 * `command` hooks only is skipped here too, and `describeInvalid` — when the
 * kind has a rule an authored file can plausibly violate — turns a rejected
 * value into a warning instead of a silent drop.
 */
function importPassthroughFields<TValue>({
  h,
  hookType,
  eventName,
  fields,
  isValid,
  describeInvalid,
  warn,
}: {
  h: Record<string, unknown>;
  hookType: HookType;
  eventName: string;
  fields: readonly PassthroughFieldSpec[];
  isValid: PassthroughValidator;
  describeInvalid?: (args: { tool: string; canonical: string; value: unknown }) => string;
  warn?: (message: string) => void;
}): Record<string, TValue> {
  const typeApplicable = fields.filter(({ commandOnly, hookTypes }) =>
    isFieldApplicable({ commandOnly, hookTypes, hookType }),
  );
  const applicable = typeApplicable.filter(({ events }) =>
    isEventApplicable({ events, eventName }),
  );
  const skipped = fields.filter(
    ({ commandOnly, hookTypes }) => !isFieldApplicable({ commandOnly, hookTypes, hookType }),
  );
  // Warned rather than dropped silently, for the callers that thread a logger
  // through: neither an inapplicable nor an unusable value survives the import,
  // so it is gone from the canonical config the next generate reads.
  for (const { tool, commandOnly, hookTypes } of skipped) {
    if (h[tool] !== undefined) {
      warn?.(
        `Dropping "${tool}" from an imported "${hookType}" hook: this tool documents it on ` +
          `${describeDocumentedHookTypes({ commandOnly, hookTypes })} hooks only, so it is not imported.`,
      );
    }
  }
  for (const { tool, events } of typeApplicable) {
    if (
      events !== undefined &&
      !isEventApplicable({ events, eventName }) &&
      h[tool] !== undefined &&
      // A `false` there is the tool's own default, matching the emit side.
      h[tool] !== false
    ) {
      warn?.(
        `Dropping "${tool}" from an imported "${hookType}" hook on "${eventName}": this tool honours ` +
          `it on ${describeEvents(events)} only, so it is not imported.`,
      );
    }
  }
  for (const { tool, canonical } of applicable) {
    if (
      describeInvalid !== undefined &&
      h[tool] !== undefined &&
      !isValid({ value: h[tool], canonical })
    ) {
      warn?.(describeInvalid({ tool, canonical, value: h[tool] }));
    }
  }
  return Object.fromEntries(
    applicable
      .filter(({ tool, canonical }) => isValid({ value: h[tool], canonical }))
      .map(({ canonical, tool }) => [canonical, h[tool] as TValue]),
  );
}

const isBooleanValue: PassthroughValidator = ({ value }) => typeof value === "boolean";
const isFiniteNumber: PassthroughValidator = ({ value }) => Number.isFinite(value);
const isNonEmptyString = (value: unknown): boolean => typeof value === "string" && value !== "";
const isEmittableString: PassthroughValidator = ({ value }) => isNonEmptyString(value);
const isEmittableArray: PassthroughValidator = ({ value }) => isStringArray(value);
const isEmittableRecord: PassthroughValidator = ({ value }) => isSafeStringRecord(value);
const isImportableArray: PassthroughValidator = ({ value }) => isSafeStringArray(value);
const isEmittableObject: PassthroughValidator = ({ value }) => isPlainObject(value);

/**
 * The canonical schema of one hook field, looked up by name. Read off the
 * schema's own shape rather than by parsing a one-field object, so a `canonical`
 * name that no longer exists resolves to `undefined` (a `looseObject` would
 * accept an unknown key and silently validate nothing) and a typo is caught by
 * the tests instead of quietly disabling the check.
 */
const CANONICAL_FIELD_SCHEMAS: Partial<Record<string, v.GenericSchema>> =
  HookDefinitionSchema.entries;

/**
 * Whether a value satisfies the constraints the canonical schema puts on the
 * field it would be imported into.
 *
 * Import needs this on top of the kind's shape check: a hand-written tool
 * settings file can hold `"shell": "zsh"`, which is a non-empty string but not
 * a member of the canonical `v.picklist(["bash", "powershell"])`. Letting it in
 * would write a `.rulesync/hooks.jsonc` that fails validation on the *next*
 * run, taking the whole hooks feature down with it.
 */
function satisfiesCanonicalField({
  value,
  canonical,
}: {
  value: unknown;
  canonical: string;
}): boolean {
  const schema = canonicalFieldSchema(canonical);
  return schema !== undefined && v.safeParse(schema, value).success;
}

/** Own properties only, so a name like `toString` resolves to nothing. */
function canonicalFieldSchema(canonical: string): v.GenericSchema | undefined {
  return Object.hasOwn(CANONICAL_FIELD_SCHEMAS, canonical)
    ? CANONICAL_FIELD_SCHEMAS[canonical]
    : undefined;
}

const isImportableString: PassthroughValidator = ({ value, canonical }) =>
  isNonEmptyString(value) && satisfiesCanonicalField({ value, canonical });

const isImportableNumber: PassthroughValidator = ({ value, canonical }) =>
  Number.isFinite(value) && satisfiesCanonicalField({ value, canonical });

const isImportableObject: PassthroughValidator = ({ value, canonical }) =>
  isPlainObject(value) && satisfiesCanonicalField({ value, canonical });

/**
 * Say which rule the value broke, so the warning names the actual constraint
 * rather than asserting a canonical rejection that may not be the reason. A
 * closed enum lists its members; a rule carrying its own message (the
 * control-character check behind `safeString`) reuses it. An object field
 * names the offending key, since a message such as "is required" does not tell
 * the reader which key is missing or malformed.
 */
function describeScalarConstraint({
  canonical,
  value,
}: {
  canonical: string;
  value: unknown;
}): string {
  const schema = canonicalFieldSchema(canonical);
  const result = schema === undefined ? undefined : v.safeParse(schema, value);
  if (result === undefined || result.success) {
    // Rejected by the kind's own rule instead: a string field is not carried
    // through empty, since the emit side would drop it again on the next run.
    return `it is not a value this field carries through.`;
  }
  const issue = result.error.issues[0];
  if (issue === undefined) {
    return `it is not a value the canonical "${canonical}" field accepts.`;
  }
  // A record's path element is the user-written key itself (a header name),
  // so it is quoted like every other value this message carries.
  const at =
    issue.path.length > 0 ? ` at ${quoteValueForWarning(issue.path.map(String).join("."))}` : "";
  return `it does not satisfy the canonical "${canonical}" field${at}: ${issue.message}.`;
}

/**
 * A hook's `url` as a warning shows it, redacted (see `redactUrlForLog`): its
 * user information or query string can hold a token.
 */
const redactHookUrl = (url: string | undefined): string | undefined =>
  url === undefined ? undefined : redactUrlForLog(url);

/**
 * A hook field's value quoted for a warning, with a `url` redacted first (see
 * `redactHookUrl`).
 */
const quoteHookFieldForWarning = ({ field, value }: { field: string; value: unknown }): string =>
  quoteValueForWarning(field === "url" && typeof value === "string" ? redactHookUrl(value) : value);

/**
 * What a warning names a hook by: its command, URL (redacted, see
 * `redactHookUrl`), tool, prompt or model, the first one it has, quoted.
 */
const quoteHookLabelForWarning = (def: HooksConfig["hooks"][string][number]): string =>
  quoteValueForWarning(
    def.command ?? redactHookUrl(def.url) ?? def.tool ?? def.prompt ?? def.model,
  );

const describeInvalidScalar = ({
  tool,
  canonical,
  value,
}: {
  tool: string;
  canonical: string;
  value: unknown;
}): string =>
  `Dropping "${tool}" (${quoteHookFieldForWarning({ field: canonical, value })}) while importing a hook: ` +
  `${describeScalarConstraint({ canonical, value })} Importing it would fail validation on the ` +
  `next run.`;

const describeInvalidArray = ({ tool }: { tool: string }): string =>
  `Dropping "${tool}" while importing a hook: it must be a list of strings without ` +
  `newline, carriage return or NUL characters.`;

/**
 * An object is quoted by its offending key rather than its value: the payload
 * can be arbitrarily large, and the missing or malformed key is what the
 * reader needs to fix.
 */
const describeInvalidObject = ({
  tool,
  canonical,
  value,
}: {
  tool: string;
  canonical: string;
  value: unknown;
}): string =>
  isPlainObject(value)
    ? `Dropping "${tool}" while importing a hook: ` +
      `${describeScalarConstraint({ canonical, value })} Importing it would fail validation ` +
      `on the next run.`
    : `Dropping "${tool}" while importing a hook: it must be an object.`;

const describeInvalidRecord = ({ tool }: { tool: string }): string =>
  `Dropping "${tool}" while importing a hook: it must be a map of strings whose keys ` +
  `are non-empty and free of "=", and whose keys and values carry no newline, ` +
  `carriage return or NUL characters.`;

/**
 * A group-level passthrough value: an object payload (e.g. AugmentCode's
 * `metadata`) or a scalar filter (e.g. Factory Droid's `commandRegex`).
 */
type GroupPassthroughValue = Record<string, unknown> | string | number;

function isGroupFieldOnEvent(events: ReadonlySet<string> | undefined, eventName: string): boolean {
  return events === undefined || events.has(eventName);
}

/**
 * Check a value against the shape its field documents. A string field also
 * rejects control characters, matching the canonical `safeString` so an
 * imported value cannot fail validation on the next generate.
 */
function isGroupPassthroughValue(
  value: unknown,
  valueType: "object" | "string" | "number" = "object",
): value is GroupPassthroughValue {
  if (valueType === "number") {
    return typeof value === "number" && Number.isFinite(value);
  }
  if (valueType === "string") {
    return typeof value === "string" && !CONTROL_CHARS.some((char) => value.includes(char));
  }
  return isPlainObject(value);
}

/**
 * Emit the configured group-level passthrough fields, taken from the first
 * definition of the group that carries one.
 */
function emitGroupPassthroughFields({
  defs,
  eventName,
  converterConfig,
  logger,
}: {
  defs: HooksConfig["hooks"][string];
  eventName: string;
  converterConfig: ToolHooksConverterConfig;
  logger?: Logger;
}): Record<string, GroupPassthroughValue> {
  const emitted: Record<string, GroupPassthroughValue> = {};
  for (const { canonical, tool, valueType, events } of converterConfig.groupPassthroughFields ??
    []) {
    const carried = defs.map((def) => def[canonical]);
    const first = carried.find((value) => isGroupPassthroughValue(value, valueType));
    if (first === undefined) {
      continue;
    }
    if (!isGroupFieldOnEvent(events, eventName)) {
      logger?.warn(
        `"${canonical}" on "${eventName}" hooks is ignored — the tool supports "${tool}" only on ` +
          `${[...(events ?? [])].map((event) => `"${event}"`).join(", ")} hooks.`,
      );
      continue;
    }
    // One value per group, so hooks sharing a matcher cannot each keep their
    // own — and a hook that asked for nothing still receives whatever the group
    // ends up with. Say so, rather than let the payload a script gets widen on
    // the strength of who else happens to share its matcher.
    const firstStable = stableJson(first);
    const agrees = (value: unknown): boolean =>
      isGroupPassthroughValue(value, valueType) && stableJson(value) === firstStable;
    if (!carried.every(agrees)) {
      logger?.warn(
        `"${tool}" belongs to the whole matcher group on "${eventName}" hooks, so every hook in ` +
          `this group gets ${quoteValueForWarning(first)} — including any that asked for something ` +
          `else, or for nothing.`,
      );
    }
    emitted[tool] = first;
  }
  return emitted;
}

/**
 * Import the configured group-level passthrough fields onto a definition,
 * reversing {@link emitGroupPassthroughFields}.
 */
function importGroupPassthroughFields({
  rawEntry,
  eventName,
  converterConfig,
}: {
  rawEntry: ToolMatcherEntry;
  eventName: string;
  converterConfig: ToolHooksConverterConfig;
}): Record<string, GroupPassthroughValue> {
  const entry = rawEntry as unknown as Record<string, unknown>;
  return Object.fromEntries(
    (converterConfig.groupPassthroughFields ?? [])
      .filter(
        ({ tool, valueType, events }) =>
          isGroupFieldOnEvent(events, eventName) && isGroupPassthroughValue(entry[tool], valueType),
      )
      .map(({ canonical, tool }) => [canonical, entry[tool] as GroupPassthroughValue]),
  );
}

/**
 * Emit the payload fields specific to a hook type — `url`/`headers`/
 * `allowedEnvVars` for http, `server`/`tool`/`input` for mcp_tool, `model`
 * for prompt/agent, `model`/`effort` for Junie's model hooks.
 * https://code.claude.com/docs/en/hooks
 */
function emitTypePayloadFields({
  def,
  hookType,
  converterConfig,
}: {
  def: HooksConfig["hooks"][string][number];
  hookType: HookType;
  converterConfig: ToolHooksConverterConfig;
}): Record<string, unknown> {
  if (hookType === "http") {
    return compact({ url: def.url, headers: def.headers, allowedEnvVars: def.allowedEnvVars });
  }
  if (hookType === "mcp_tool") {
    return compact({ server: def.server, tool: def.tool, input: def.input });
  }
  if ((hookType === "prompt" || hookType === "agent") && converterConfig.emitsPromptModel) {
    return compact({ model: def.model });
  }
  if (hookType === "model") {
    // Only reachable for a tool that lists `model` in `supportedHookTypes`
    // (JetBrains Junie). https://junie.jetbrains.com/docs/junie-cli-hooks.html
    return compact({ model: def.model, effort: def.effort });
  }
  return {};
}

/**
 * Convert the definitions of a single matcher group into tool hook entries,
 * honoring supported hook types and passthrough fields.
 */
function isSupportedHookType({
  type,
  converterConfig,
}: {
  type: HookType | undefined;
  converterConfig: ToolHooksConverterConfig;
}): boolean {
  return converterConfig.supportedHookTypes?.has(type ?? "command") ?? true;
}

/**
 * The hook types the tool runs on this event (see `eventHookTypes`), or
 * `undefined` when the event accepts every supported type. A tool-native event
 * key from an override block is looked up under its canonical name.
 */
function eventHookTypesFor({
  eventName,
  converterConfig,
}: {
  eventName: string;
  converterConfig: ToolHooksConverterConfig;
}): ReadonlySet<HookType> | undefined {
  if (converterConfig.eventHookTypes === undefined) {
    return undefined;
  }
  return lookupOwn({
    record: converterConfig.eventHookTypes,
    key: toCanonicalEventName({ eventName, converterConfig }),
  });
}

function toToolEventName({
  eventName,
  converterConfig,
}: {
  eventName: string;
  converterConfig: ToolHooksConverterConfig;
}): string {
  return (
    lookupOwn({ record: converterConfig.canonicalToToolEventNames, key: eventName }) ?? eventName
  );
}

function toCanonicalEventName({
  eventName,
  converterConfig,
}: {
  eventName: string;
  converterConfig: ToolHooksConverterConfig;
}): string {
  return (
    lookupOwn({ record: converterConfig.toolToCanonicalEventNames, key: eventName }) ?? eventName
  );
}

/**
 * Whether the tool skips (rather than runs) this hook type on this event, per
 * `eventHookTypes`. A type the tool fails closed on
 * (`failClosedEventHookTypeEvents`) is not skipped: it is emitted with a
 * warning instead.
 */
function isSkippedOnEvent({
  hookType,
  eventName,
  converterConfig,
}: {
  hookType: HookType;
  eventName: string;
  converterConfig: ToolHooksConverterConfig;
}): boolean {
  const eventTypes = eventHookTypesFor({ eventName, converterConfig });
  if (eventTypes === undefined || eventTypes.has(hookType)) {
    return false;
  }
  return !(
    converterConfig.failClosedEventHookTypeEvents?.has(
      toCanonicalEventName({ eventName, converterConfig }),
    ) ?? false
  );
}

export type KeywordPassthroughFieldSpec = NonNullable<
  ToolHooksConverterConfig["keywordPassthroughFields"]
>[number];

/**
 * Whether a keyword field applies to this hook, warning about the reason when
 * it does not. Shared by both directions: the field is unusable on the tool
 * side either way, so the value is dropped rather than carried into a config
 * the tool would ignore or refuse.
 */
function isKeywordFieldApplicable({
  spec,
  hookType,
  eventName,
  flags,
  direction,
  warn,
}: {
  spec: KeywordPassthroughFieldSpec;
  hookType: HookType;
  eventName: string;
  /** The hook the field sits on, read for {@link KeywordPassthroughFieldSpec.ignoredWhenFlags}. */
  flags: Readonly<Record<string, unknown>>;
  direction: "generated" | "imported";
  warn?: (message: string) => void;
}): boolean {
  const { canonical, tool, commandOnly, hookTypes, events, ignoredEvents, ignoredWhenFlags } = spec;
  const field = direction === "generated" ? canonical : tool;
  if (!isFieldApplicable({ commandOnly, hookTypes, hookType })) {
    warn?.(
      `Dropping "${field}" from a "${hookType}" hook on "${eventName}": this tool documents ` +
        `"${tool}" on ${describeDocumentedHookTypes({ commandOnly, hookTypes })} hooks only, ` +
        `so it is not ${direction}.`,
    );
    return false;
  }
  if (events !== undefined && !events.has(eventName)) {
    warn?.(
      `Dropping "${field}" from a "${hookType}" hook on "${eventName}": this tool honours ` +
        `"${tool}" on ${describeEvents(events)} only, so it is not ${direction}.`,
    );
    return false;
  }
  if (ignoredEvents?.has(eventName)) {
    warn?.(
      `Dropping "${field}" from a "${hookType}" hook on "${eventName}": this tool ignores ` +
        `"${tool}" on "${eventName}", so it is not ${direction}.`,
    );
    return false;
  }
  const setFlag =
    hookType === "command" ? ignoredWhenFlags?.find((flag) => flags[flag] === true) : undefined;
  if (setFlag !== undefined) {
    warn?.(
      `Dropping "${field}" from a "${hookType}" hook on "${eventName}": this tool ignores ` +
        `"${tool}" on a hook that sets "${setFlag}", so it is not ${direction}.`,
    );
    return false;
  }
  return true;
}

/**
 * Emit the keyword passthrough fields: a canonical `true` becomes the tool's
 * keyword, while `false` is omitted as the tool's own default (unless the spec
 * sets `writesFalseValue`). A `true` the
 * tool would not honour on this hook is warned about, like the other kinds;
 * a `false` there is dropped silently, since omitting it changes nothing.
 */
export function emitKeywordFields({
  def,
  hookType,
  eventName,
  fields,
  warn,
}: {
  def: HooksConfig["hooks"][string][number];
  hookType: HookType;
  eventName: string;
  fields: readonly KeywordPassthroughFieldSpec[];
  warn?: (message: string) => void;
}): Record<string, string> {
  const emitted: Record<string, string> = {};
  for (const spec of fields) {
    const value = def[spec.canonical];
    const keyword =
      value === false && spec.writesFalseValue === true
        ? spec.falseValue
        : value === true
          ? spec.trueValue
          : undefined;
    if (keyword === undefined) {
      continue;
    }
    if (
      isKeywordFieldApplicable({
        spec,
        hookType,
        eventName,
        flags: def,
        direction: "generated",
        warn: value === true ? warn : undefined,
      })
    ) {
      emitted[spec.tool] = keyword;
    }
  }
  return emitted;
}

/**
 * Import the keyword passthrough fields back into canonical booleans,
 * reversing {@link emitKeywordFields}. Only the two documented keywords are
 * read; anything else is warned about and dropped, so a typo in a hand-written
 * tool file never lands in `.rulesync/hooks.*` as a boolean it did not mean.
 */
export function importKeywordFields({
  h,
  hookType,
  eventName,
  fields,
  warn,
}: {
  h: Record<string, unknown>;
  hookType: HookType;
  eventName: string;
  fields: readonly KeywordPassthroughFieldSpec[];
  warn?: (message: string) => void;
}): Record<string, boolean> {
  const imported: Record<string, boolean> = {};
  for (const spec of fields) {
    const value = h[spec.tool];
    if (value === undefined) {
      continue;
    }
    if (
      !isKeywordFieldApplicable({
        spec,
        hookType,
        eventName,
        flags: h,
        direction: "imported",
        warn,
      })
    ) {
      continue;
    }
    if (value === spec.trueValue) {
      imported[spec.canonical] = true;
    } else if (spec.falseValue !== undefined && value === spec.falseValue) {
      imported[spec.canonical] = false;
    } else {
      warn?.(
        `Dropping "${spec.tool}" from an imported "${hookType}" hook on "${eventName}": ` +
          `${quoteValueForWarning(value)} is not a value this tool documents for it.`,
      );
    }
  }
  return imported;
}

/**
 * Emit every per-hook passthrough kind for one canonical definition.
 */
function emitAllPassthroughFields({
  def,
  hookType,
  eventName,
  converterConfig,
  warn,
}: {
  def: HooksConfig["hooks"][string][number];
  hookType: HookType;
  eventName: string;
  converterConfig: ToolHooksConverterConfig;
  warn?: (message: string) => void;
}): Record<string, unknown> {
  return {
    ...emitPassthroughFields<boolean>({
      def,
      hookType,
      eventName,
      fields: converterConfig.booleanPassthroughFields ?? [],
      isValid: isBooleanValue,
      warn,
    }),
    ...emitKeywordFields({
      def,
      hookType,
      eventName,
      fields: converterConfig.keywordPassthroughFields ?? [],
      warn,
    }),
    ...emitPassthroughFields<number>({
      def,
      hookType,
      eventName,
      fields: converterConfig.numberPassthroughFields ?? [],
      isValid: isFiniteNumber,
      warn,
    }),
    ...emitPassthroughFields<string>({
      def,
      hookType,
      eventName,
      fields: converterConfig.stringPassthroughFields ?? [],
      isValid: isEmittableString,
      warn,
    }),
    ...emitPassthroughFields<string[]>({
      def,
      hookType,
      eventName,
      fields: converterConfig.arrayPassthroughFields ?? [],
      isValid: isEmittableArray,
      warn,
    }),
    ...emitPassthroughFields<Record<string, string>>({
      def,
      hookType,
      eventName,
      fields: converterConfig.recordPassthroughFields ?? [],
      isValid: isEmittableRecord,
      warn,
    }),
    ...emitPassthroughFields<Record<string, unknown>>({
      def,
      hookType,
      eventName,
      fields: converterConfig.objectPassthroughFields ?? [],
      isValid: isEmittableObject,
      warn,
    }),
  };
}

/**
 * Why a definition must not be emitted for this tool, or `undefined` when it
 * can be: the tool does not run its hook type on this event (see
 * `eventHookTypes`), or it carries a restricting field the tool refuses to
 * honour (see `skippedWhenFields`).
 */
function describeExportSkipReason({
  def,
  hookType,
  eventName,
  converterConfig,
}: {
  def: HooksConfig["hooks"][string][number];
  hookType: HookType;
  eventName: string;
  converterConfig: ToolHooksConverterConfig;
}): string | undefined {
  const eventTypes = eventHookTypesFor({ eventName, converterConfig });
  if (eventTypes !== undefined && isSkippedOnEvent({ hookType, eventName, converterConfig })) {
    return (
      `Skipping a "${eventName}" ${hookType} hook ` +
      `(${quoteHookLabelForWarning(def)}): ` +
      `this tool does not run ${hookType} hooks on this event ` +
      `(supported types: ${[...eventTypes].join(", ")}).`
    );
  }
  if (
    (hookType === "prompt" || hookType === "agent") &&
    (eventTypes === undefined || eventTypes.has(hookType)) &&
    (typeof def.prompt !== "string" || def.prompt.trim() === "")
  ) {
    return (
      `Skipping a "${eventName}" ${hookType} hook with no "prompt": it is required, ` +
      `and without it the tool cannot run the hook and may refuse the file.`
    );
  }
  const carriesWhen =
    isPlainObject(def.when) &&
    !(converterConfig.groupPassthroughFields ?? []).some(({ canonical }) => canonical === "when");
  if (carriesWhen) {
    // `when` restricts when a hook runs (JetBrains Junie's matcher-entry
    // condition); emitting the hook without it would make it run in every
    // session.
    return (
      `Skipping a "${eventName}" ${hookType} hook ` +
      `(${quoteHookLabelForWarning(def)}): ` +
      `this tool does not support its "when" condition (${quoteValueForWarning(def.when)}), ` +
      `and without it the hook would run in every session.`
    );
  }
  const field = converterConfig.skippedWhenFields?.find((name) => isNonEmptyString(def[name]));
  if (field === undefined) {
    return undefined;
  }
  return (
    `Skipping a "${eventName}" ${hookType} hook (${quoteHookLabelForWarning(def)}): ` +
    `this tool does not support its "${field}" condition (${quoteValueForWarning(def[field])}), ` +
    `and without it the hook would run on every call its matcher selects.`
  );
}

/**
 * Whether a definition can be emitted for this tool: its hook type is one the
 * tool supports, and it carries no restricting field the tool refuses to
 * honour (warned about here).
 */
function isEmittableDefinition({
  def,
  hookType,
  eventName,
  converterConfig,
  warn,
}: {
  def: HooksConfig["hooks"][string][number];
  hookType: HookType;
  eventName: string;
  converterConfig: ToolHooksConverterConfig;
  warn?: (message: string) => void;
}): boolean {
  if (!isSupportedHookType({ type: hookType, converterConfig })) {
    return false;
  }
  const skipReason = describeExportSkipReason({ def, hookType, eventName, converterConfig });
  if (skipReason !== undefined) {
    warn?.(skipReason);
    return false;
  }
  const eventTypes = eventHookTypesFor({ eventName, converterConfig });
  if (eventTypes !== undefined && !eventTypes.has(hookType)) {
    // Only reachable for a fail-closed event (see `isSkippedOnEvent`).
    warn?.(
      `Keeping a "${eventName}" ${hookType} hook ` +
        `(${quoteHookLabelForWarning(def)}) ` +
        `although this tool cannot run ${hookType} hooks on this event ` +
        `(supported types: ${[...eventTypes].join(", ")}): it blocks everything the hook ` +
        `matches instead. Use one of the supported types to make the hook a working check.`,
    );
  }
  return true;
}

function buildToolHooks({
  defs,
  eventName,
  converterConfig,
  warn,
}: {
  defs: HooksConfig["hooks"][string];
  eventName: string;
  converterConfig: ToolHooksConverterConfig;
  warn?: (message: string) => void;
}): Array<Record<string, unknown>> {
  const hooks: Array<Record<string, unknown>> = [];
  for (const def of defs) {
    const hookType = def.type ?? "command";
    if (!isEmittableDefinition({ def, hookType, eventName, converterConfig, warn })) {
      continue;
    }
    const command = applyCommandPrefix({ def, converterConfig });
    // The group carries a non-command hook's `async`, so the per-hook field
    // (and its "command hooks only" warning) does not apply.
    const passthroughDef = isGroupAsyncDefinition({ def, converterConfig })
      ? { ...def, async: undefined }
      : def;
    hooks.push({
      // Spread every passthrough field first so the explicitly-handled core
      // fields below always win: a misconfigured `tool` name (e.g. mapping onto
      // "type"/"command") can never silently shadow them.
      ...emitAllPassthroughFields({
        def: passthroughDef,
        hookType,
        eventName,
        converterConfig,
        warn,
      }),
      type: hookType,
      // Only a command hook runs its `command`; on another type it is a
      // leftover the tool would ignore or refuse.
      ...(hookType === "command" && command !== undefined && command !== null && { command }),
      ...(def.timeout !== undefined &&
        def.timeout !== null && {
          timeout: emitTimeout({ timeout: def.timeout, converterConfig }),
        }),
      ...(def.prompt !== undefined && def.prompt !== null && { prompt: def.prompt }),
      // Type-specific payload fields (https://code.claude.com/docs/en/hooks).
      // Gated per type so e.g. an `url` authored on a command hook never
      // leaks into the generated config.
      ...emitTypePayloadFields({ def, hookType, converterConfig }),
      ...(converterConfig.passthroughFields?.includes("name") &&
        def.name !== undefined &&
        def.name !== null && { name: def.name }),
      ...(converterConfig.passthroughFields?.includes("description") &&
        def.description !== undefined &&
        def.description !== null && { description: def.description }),
    });
  }
  return hooks;
}

/**
 * A `warn` that says each distinct thing once per conversion.
 */
export function warnOnce(logger: Logger | undefined): (message: string) => void {
  const seen = new Set<string>();
  return (message) => {
    if (seen.has(message)) {
      return;
    }
    seen.add(message);
    logger?.warn(message);
  };
}

/**
 * Convert canonical hooks config to tool-specific format (shared by Claude and Factory Droid).
 * Uses explicit event name mapping tables rather than algorithmic case conversion,
 * since tool event names may differ entirely from canonical names
 * (e.g. beforeSubmitPrompt → UserPromptSubmit).
 */
export function canonicalToToolHooks({
  config,
  toolOverrideHooks,
  converterConfig,
  logger,
}: {
  config: HooksConfig;
  toolOverrideHooks: HooksConfig["hooks"] | undefined;
  converterConfig: ToolHooksConverterConfig;
  logger?: Logger;
}): Record<string, unknown[]> {
  // A field authored in the wrong place is usually authored once and matched by
  // several hooks of the same event, so the same sentence would otherwise be
  // repeated per hook. It names the canonical field, the hook type and the
  // event, so one line already says everything the user needs.
  const warn = warnOnce(logger);
  const { effectiveHooks, replacedHooks } = buildEffectiveHooks({
    config,
    toolOverrideHooks,
    converterConfig,
    warn,
  });
  const result: Record<string, unknown[]> = {};
  for (const [eventName, definitions] of Object.entries(effectiveHooks)) {
    const toolEventName = toToolEventName({ eventName, converterConfig });
    const byMatcher = groupDefinitionsByMatcher({
      definitions,
      eventName,
      converterConfig,
      warn,
    });
    const entries: unknown[] = [];
    const isNoMatcherEvent = converterConfig.noMatcherEvents?.has(eventName) ?? false;
    for (const { matcher: matcherKey, defs } of byMatcher.values()) {
      if (isNoMatcherEvent && matcherKey) {
        logger?.warn(
          `matcher "${matcherKey}" on "${eventName}" hook will be ignored — this event does not support matchers`,
        );
      }
      const hooks = buildToolHooks({ defs, eventName, converterConfig, warn });
      if (hooks.length === 0) {
        continue;
      }
      const includeMatcher = matcherKey && !isNoMatcherEvent;
      // Only the definitions that survived the hook-type filter: a hook this
      // tool cannot express must not decide a field for the ones it does.
      const emittedDefs = defs.filter(({ type }) => {
        const hookType = type ?? "command";
        return (
          isSupportedHookType({ type: hookType, converterConfig }) &&
          !isSkippedOnEvent({ hookType, eventName, converterConfig })
        );
      });
      const groupFields = {
        ...emitGroupPassthroughFields({ defs: emittedDefs, eventName, converterConfig, logger }),
        ...emitMatcherGroupFlags({ defs: emittedDefs, converterConfig }),
      };
      // Group fields first, so a tool-side name colliding with `matcher` or
      // `hooks` could never shadow them — the ordering each per-hook
      // passthrough field already uses.
      entries.push(
        includeMatcher ? { ...groupFields, matcher: matcherKey, hooks } : { ...groupFields, hooks },
      );
    }
    if (entries.length > 0) {
      result[toolEventName] = entries;
    }
  }
  warnOnEmptiedEvents({ replacedHooks, toolHooks: result, converterConfig, warn });
  return result;
}

/**
 * Strip the project directory variable from a tool command string, converting
 * it back to `./`-relative paths (see `stripProjectDirVariable`).
 *
 * With `warn`, a command that loses a variable generate will not put back (a
 * data argument such as `npx prettier --write "$VAR"/src`) is reported: its
 * path is resolved against the hook's working directory once regenerated.
 */
function stripCommandPrefix({
  command,
  args,
  shell,
  converterConfig,
  warn,
}: {
  command: unknown;
  args: unknown;
  shell: unknown;
  converterConfig: ToolHooksConverterConfig;
  warn?: (message: string) => void;
}): string | undefined {
  const cmd = typeof command === "string" ? command : undefined;
  const { projectDirVar } = converterConfig;
  if (projectDirVar === "" || typeof cmd !== "string") {
    return cmd;
  }
  let stripped = cmd;
  for (const variable of [projectDirVar, ...(converterConfig.importedProjectDirVarAliases ?? [])]) {
    const before = stripped;
    const result = importProjectDirVariable({
      command: before,
      projectDirVar: variable,
      // The exec form's command is one executable path, not shell words, and a
      // non-POSIX shell's words are not what the scanner understands.
      firstWordOnly:
        isExecFormHook({ args, converterConfig }) || !runsInPosixShell({ shell, converterConfig }),
      acceptsFailClosedForm: converterConfig.failsClosedOnEmptyProjectDirVar ?? false,
    });
    stripped = result.command;
    // A tool that never anchors commands runs them from the project root, so
    // a stripped data path still resolves to the same file there.
    if (warn && result.unrestored && !converterConfig.stripsProjectDirVarOnImportOnly) {
      warn(
        `Hook command ${quoteValueForWarning(cmd)} was imported as ${quoteValueForWarning(stripped)}: ` +
          `a ${variable} path that is not a script the command runs becomes relative to the ` +
          `hook's working directory and is not restored on generate. Put the exact command in a ` +
          `tool-specific hooks override (such as "claudecode.hooks") to keep the variable.`,
      );
    }
    if (warn && result.retained) {
      warn(
        `Hook command ${quoteValueForWarning(cmd)} keeps ${variable} in an assignment or ` +
          `option value, or in a later word of a command whose later words are not normalized, ` +
          `so the imported command still refers to it and other tools that do not define it ` +
          `receive it verbatim. Put the exact command in a tool-specific hooks override (such as ` +
          `"claudecode.hooks") if other tools should not see it.`,
      );
    }
  }
  return stripped;
}

/**
 * Hook types preserved verbatim on import — Claude Code's five documented
 * handler types. Anything else is coerced to `command` as before.
 * https://code.claude.com/docs/en/hooks
 */
const IMPORTED_HOOK_TYPES = new Set<HookType>(["command", "prompt", "http", "mcp_tool", "agent"]);

function isImportedHookType(value: unknown): value is HookType {
  return typeof value === "string" && IMPORTED_HOOK_TYPES.has(value as HookType);
}

/**
 * The canonical hook type a tool-side `type` value denotes: the canonical type
 * an {@link ToolHooksConverterConfig.importedHookTypeAliases} entry maps it to
 * when it has one, otherwise the value itself when it is a canonical type, and
 * `command` for anything else.
 */
function resolveImportedHookType({
  value,
  converterConfig,
}: {
  value: unknown;
  converterConfig: ToolHooksConverterConfig;
}): HookType {
  const aliases = converterConfig.importedHookTypeAliases;
  if (aliases !== undefined && typeof value === "string") {
    const aliased = lookupOwn({ record: aliases, key: value });
    if (aliased !== undefined) return aliased;
  }
  return isImportedHookType(value) ? value : "command";
}

function isStringRecord(value: unknown): value is Record<string, string> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  return Object.values(value).every((item) => typeof item === "string");
}

/** Compare object values without letting key order decide the answer. */
function stableJson(value: Record<string, unknown> | string | number): string {
  if (typeof value !== "object") {
    return JSON.stringify(value);
  }
  return JSON.stringify(
    Object.fromEntries(Object.entries(value).toSorted(([a], [b]) => a.localeCompare(b))),
  );
}

/**
 * A string map safe to hand a tool as a hook's environment block. On top of
 * {@link isStringRecord} it rejects a non-plain object (a class instance is not
 * data) and applies the control-character rule to the values, as
 * {@link isSafeStringArray} does for `args`.
 *
 * The keys are checked more strictly than the values. A tool builds each entry
 * back into a `KEY=VALUE` string for the spawned process, so a key holding `=`
 * (or a control character, or nothing at all) names a different variable than
 * it appears to — `PATH=/tmp/evil` written as a key would set `PATH`. An
 * authored `.rulesync/hooks.*` can arrive via `rulesync fetch`, so that is not
 * a shape to pass along.
 */
function isSafeStringRecord(value: unknown): value is Record<string, string> {
  if (!isPlainObject(value) || !isStringRecord(value)) {
    return false;
  }
  return Object.entries(value).every(([key, entry]) => isSafeEnvEntry({ key, value: entry }));
}

/**
 * Whether one `env` entry survives the rule {@link isSafeStringRecord} applies
 * to the whole map. Exported for the adapters that hand a tool an environment
 * block outside the shared converter (Tabnine, whose hook shape it does not
 * express) so they drop the same entries this one does.
 */
export function isSafeEnvEntry(entry: { key: string; value: unknown }): boolean {
  const { key, value } = entry;
  return (
    typeof value === "string" &&
    key !== "" &&
    !key.includes("=") &&
    !CONTROL_CHARS.some((char) => key.includes(char) || value.includes(char))
  );
}

/**
 * Control characters cannot ride from an existing tool config into a canonical
 * field the schema guards with `safeString`, or the next generate fails
 * validation on a file this import itself wrote — and the hooks feature is
 * skipped wholesale when that read fails. Exported for the adapters that read
 * `args` outside the shared converter (Qwen Code) so they apply the same rule.
 */
export function isSafeStringArray(value: unknown): value is string[] {
  return (
    isStringArray(value) &&
    value.every((entry) => !CONTROL_CHARS.some((char) => entry.includes(char)))
  );
}

/**
 * A raw string kept only if the canonical field it would land in accepts it,
 * warning when it does not. The canonical string fields are guarded by
 * `safeString`, so an existing tool config carrying a control character would
 * otherwise be imported into a file the next generate refuses to read.
 */
function importCanonicalString({
  value,
  canonical,
  warn,
}: {
  value: unknown;
  canonical: string;
  warn?: (message: string) => void;
}): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  if (satisfiesCanonicalField({ value, canonical })) {
    return value;
  }
  warn?.(describeInvalidScalar({ tool: canonical, canonical, value }));
  return undefined;
}

/**
 * Import the payload fields specific to a hook type, type-checking each raw
 * value before it enters the canonical definition.
 */
function importTypePayloadFields({
  h,
  hookType,
  warn,
}: {
  h: Record<string, unknown>;
  hookType: HookType;
  warn?: (message: string) => void;
}): Partial<HooksConfig["hooks"][string][number]> {
  if (hookType === "http") {
    const url = importCanonicalString({ value: h.url, canonical: "url", warn });
    // The canonical check covers the header values too: they carry
    // `safeString`, which the shape check alone does not enforce — and a
    // newline in a header value is the header-splitting shape. The warning
    // names the offending header only: a header value is where a token sits.
    const headers =
      isStringRecord(h.headers) &&
      !satisfiesCanonicalField({ value: h.headers, canonical: "headers" })
        ? (warn?.(
            describeInvalidObject({ tool: "headers", canonical: "headers", value: h.headers }),
          ),
          undefined)
        : h.headers;
    return {
      ...(url !== undefined && { url }),
      ...(isStringRecord(headers) && { headers }),
      ...(isStringArray(h.allowedEnvVars) && { allowedEnvVars: h.allowedEnvVars }),
    };
  }
  if (hookType === "mcp_tool") {
    const server = importCanonicalString({ value: h.server, canonical: "server", warn });
    const tool = importCanonicalString({ value: h.tool, canonical: "tool", warn });
    return {
      ...(server !== undefined && { server }),
      ...(tool !== undefined && { tool }),
      ...(h.input !== null &&
        typeof h.input === "object" &&
        !Array.isArray(h.input) && { input: h.input as Record<string, unknown> }),
    };
  }
  if (hookType === "prompt" || hookType === "agent") {
    const model = importCanonicalString({ value: h.model, canonical: "model", warn });
    return model !== undefined ? { model } : {};
  }
  if (hookType === "model") {
    const model = importCanonicalString({ value: h.model, canonical: "model", warn });
    const effort = importCanonicalString({ value: h.effort, canonical: "effort", warn });
    return {
      ...(model !== undefined && { model }),
      ...(effort !== undefined && { effort }),
    };
  }
  return {};
}

/**
 * A `failClosed` the tool spells as a boolean (Grok Build's `failClosed`,
 * Devin's `fail_closed`, Junie's `blockOnError`) but sets to something else
 * than a boolean or `null` (which reads as unset), kept as written where the
 * field applies. Dropped, the hook would quietly be
 * left to the destination's default on a failure, so, as with a Cursor hook,
 * the value stays for `import` and `convert` to refuse.
 */
function importMalformedFailClosed({
  h,
  hookType,
  eventName,
  fields,
}: {
  h: Record<string, unknown>;
  hookType: HookType;
  eventName: string;
  fields: readonly PassthroughFieldSpec[];
}): { failClosed?: unknown } {
  const spec = fields.find(
    ({ canonical, commandOnly, hookTypes, events }) =>
      canonical === "failClosed" &&
      isFieldApplicable({ commandOnly, hookTypes, hookType }) &&
      isEventApplicable({ events, eventName }),
  );
  const value = spec === undefined ? undefined : h[spec.tool];
  return value === undefined || value === null || typeof value === "boolean"
    ? {}
    : { failClosed: value };
}

/**
 * Import every per-hook passthrough kind for one tool hook record, reversing
 * the emit side in {@link buildToolHooks}.
 */
function importAllPassthroughFields({
  h,
  hookType,
  eventName,
  converterConfig,
  warn,
}: {
  h: Record<string, unknown>;
  hookType: HookType;
  eventName: string;
  converterConfig: ToolHooksConverterConfig;
  warn?: (message: string) => void;
}): Record<string, unknown> {
  return {
    ...importPassthroughFields<boolean>({
      h,
      hookType,
      eventName,
      fields: converterConfig.booleanPassthroughFields ?? [],
      isValid: isBooleanValue,
      warn,
    }),
    ...importMalformedFailClosed({
      h,
      hookType,
      eventName,
      fields: converterConfig.booleanPassthroughFields ?? [],
    }),
    ...importKeywordFields({
      h,
      hookType,
      eventName,
      fields: converterConfig.keywordPassthroughFields ?? [],
      warn,
    }),
    ...importPassthroughFields<number>({
      h,
      hookType,
      eventName,
      fields: converterConfig.numberPassthroughFields ?? [],
      // Stricter than the emit side: a value the canonical schema narrows
      // further (an integer, a non-negative one) must not be imported only to
      // fail validation on the next run.
      isValid: isImportableNumber,
      describeInvalid: describeInvalidScalar,
      warn,
    }),
    ...importPassthroughFields<string>({
      h,
      hookType,
      eventName,
      fields: converterConfig.stringPassthroughFields ?? [],
      // Stricter than the emit side: a hand-written settings file can hold a
      // string the canonical field rejects (an off-enum `shell`, a control
      // character in a `safeString` field).
      isValid: isImportableString,
      describeInvalid: describeInvalidScalar,
      warn,
    }),
    ...importPassthroughFields<string[]>({
      h,
      hookType,
      eventName,
      fields: converterConfig.arrayPassthroughFields ?? [],
      // Stricter than the emit side: control characters cannot ride from an
      // existing tool config into a canonical field guarded by `safeString`.
      isValid: isImportableArray,
      describeInvalid: describeInvalidArray,
      warn,
    }),
    ...importPassthroughFields<Record<string, string>>({
      h,
      hookType,
      eventName,
      fields: converterConfig.recordPassthroughFields ?? [],
      isValid: isEmittableRecord,
      describeInvalid: describeInvalidRecord,
      warn,
    }),
    ...importPassthroughFields<Record<string, unknown>>({
      h,
      hookType,
      eventName,
      fields: converterConfig.objectPassthroughFields ?? [],
      // Stricter than the emit side: the canonical field declares the keys the
      // object must carry, and a hand-written tool config need not.
      isValid: isImportableObject,
      describeInvalid: describeInvalidObject,
      warn,
    }),
  };
}

/**
 * Convert a single tool hook record into a canonical hook definition.
 */
function toolHookToCanonical({
  h,
  rawEntry,
  eventName,
  converterConfig,
  warn,
}: {
  h: Record<string, unknown>;
  rawEntry: ToolMatcherEntry;
  eventName: string;
  converterConfig: ToolHooksConverterConfig;
  warn?: (message: string) => void;
}): HooksConfig["hooks"][string][number] {
  const hookType = resolveImportedHookType({ value: h.type, converterConfig });
  // A value that defines this hook type has already been checked by
  // `describeHookSkipReason`; this catches the same field left on a type it
  // does not define, where losing it alone changes nothing.
  const command = importCanonicalString({
    value: stripCommandPrefix({
      command: h.command,
      args: h.args,
      shell: h.shell,
      converterConfig,
      warn,
    }),
    canonical: "command",
    warn,
  });
  const timeout =
    typeof h.timeout === "number"
      ? importTimeout({ timeout: h.timeout, converterConfig })
      : undefined;
  const prompt = importCanonicalString({ value: h.prompt, canonical: "prompt", warn });
  const name = importCanonicalString({ value: h.name, canonical: "name", warn });
  const description = importCanonicalString({
    value: h.description,
    canonical: "description",
    warn,
  });
  const matcher =
    typeof rawEntry.matcher === "string" && converterConfig.matcherTranslation
      ? converterConfig.matcherTranslation.toCanonical(rawEntry.matcher, { eventName, warn })
      : rawEntry.matcher;
  return {
    type: hookType,
    ...(command !== undefined && command !== null && { command }),
    ...(timeout !== undefined && timeout !== null && { timeout }),
    ...(prompt !== undefined && prompt !== null && { prompt }),
    // Type-specific payload fields, preserved so http/mcp_tool/agent hooks
    // found in an existing settings file round-trip instead of silently
    // degrading to broken command hooks.
    ...importTypePayloadFields({ h, hookType, warn }),
    ...(converterConfig.passthroughFields?.includes("name") && name !== undefined && { name }),
    ...(converterConfig.passthroughFields?.includes("description") &&
      description !== undefined && { description }),
    ...importAllPassthroughFields({ h, hookType, eventName, converterConfig, warn }),
    ...importMatcherGroupFlags({ rawEntry, h, hookType, eventName, converterConfig, warn }),
    ...importGroupPassthroughFields({ rawEntry, eventName, converterConfig }),
    ...(matcher !== undefined && matcher !== null && matcher !== "" && { matcher }),
  };
}

/**
 * The fields whose value decides what a hook *is*, listed per hook type. When
 * one of them cannot be imported, dropping just the field would leave
 * something worse than nothing: a hook that loses its body runs nothing, and
 * one that loses its `matcher` fires on *everything* — a silent widening of
 * what the imported rule does. So the whole definition is skipped instead,
 * with the reason named. A field that does not define *this* type (a `prompt`
 * left on a command hook) is not one of them: it is dropped on its own, the
 * way any other unusable field is.
 */
function definingFields({
  h,
  rawEntry,
  hookType,
  converterConfig,
}: {
  h: Record<string, unknown>;
  rawEntry: ToolMatcherEntry;
  hookType: HookType;
  converterConfig: ToolHooksConverterConfig;
}): Array<{ field: string; value: unknown }> {
  const fields: Array<{ field: string; value: unknown }> = [
    // The matcher restricts every hook of the group, whatever their types.
    { field: "matcher", value: rawEntry.matcher },
  ];
  if (hookType === "command") {
    fields.push({
      // Only a string carries a prefix to strip, and that is the form the
      // canonical file would hold. Anything else is reported as authored, so a
      // `command` that is a number or a list is caught rather than read as
      // "no command".
      field: "command",
      value:
        typeof h.command === "string"
          ? stripCommandPrefix({
              command: h.command,
              args: h.args,
              shell: h.shell,
              converterConfig,
            })
          : h.command,
    });
  }
  if (hookType === "prompt" || hookType === "agent") {
    fields.push({ field: "prompt", value: h.prompt });
  }
  if (hookType === "http") {
    fields.push({ field: "url", value: h.url });
  }
  if (hookType === "mcp_tool") {
    fields.push({ field: "server", value: h.server }, { field: "tool", value: h.tool });
  }
  if (hookType === "model") {
    fields.push({ field: "model", value: h.model });
  }
  // `if` narrows when the hook runs, like `matcher`: importing the hook
  // without an unusable condition would make it fire on every call its
  // matcher selects. An empty string carries no condition and is left to the
  // passthrough import, which drops it.
  for (const { canonical, tool } of converterConfig.stringPassthroughFields ?? []) {
    if (canonical === "if" && h[tool] !== "") {
      fields.push({ field: "if", value: h[tool] });
    }
  }
  return fields;
}

/**
 * Why no hook of this matcher group can be imported, or `undefined` when they
 * can. A group field that *restricts* when its hooks run (`subdividesGroup`)
 * is the group-level twin of `matcher`: importing the group without it would
 * widen every hook in it, so the group is skipped instead.
 */
function describeGroupSkipReason({
  rawEntry,
  eventName,
  converterConfig,
}: {
  rawEntry: ToolMatcherEntry;
  eventName: string;
  converterConfig: ToolHooksConverterConfig;
}): string | undefined {
  const entry = rawEntry as unknown as Record<string, unknown>;
  for (const {
    tool,
    valueType,
    subdividesGroup,
    events,
    onInvalidImport,
  } of converterConfig.groupPassthroughFields ?? []) {
    const value = entry[tool];
    if (
      subdividesGroup !== true ||
      onInvalidImport === "drop-field" ||
      value === undefined ||
      !isGroupFieldOnEvent(events, eventName)
    ) {
      continue;
    }
    if (!isGroupPassthroughValue(value, valueType)) {
      return (
        `Skipping the hooks of a matcher group while importing: its "${tool}" ` +
        `(${quoteValueForWarning(value)}) is unusable, and these hooks run only where it matches. ` +
        `Importing them without it would widen when they fire, so they are skipped.`
      );
    }
  }
  return undefined;
}

/**
 * Warn about each `"drop-field"` group value that is present but unusable;
 * {@link importGroupPassthroughFields} leaves it off the imported hooks.
 */
function warnDroppedGroupFields({
  rawEntry,
  eventName,
  converterConfig,
  warn,
}: {
  rawEntry: ToolMatcherEntry;
  eventName: string;
  converterConfig: ToolHooksConverterConfig;
  warn?: (message: string) => void;
}): void {
  const entry = rawEntry as unknown as Record<string, unknown>;
  for (const {
    tool,
    valueType,
    events,
    onInvalidImport,
  } of converterConfig.groupPassthroughFields ?? []) {
    const value = entry[tool];
    if (
      onInvalidImport === "drop-field" &&
      value !== undefined &&
      isGroupFieldOnEvent(events, eventName) &&
      !isGroupPassthroughValue(value, valueType)
    ) {
      warn?.(
        `Dropping the unusable "${tool}" (${quoteValueForWarning(value)}) of a "${eventName}" ` +
          `matcher group while importing; its hooks are imported without it.`,
      );
    }
  }
}

/**
 * Why this hook cannot be imported, or `undefined` when it can.
 */
function describeHookSkipReason({
  h,
  rawEntry,
  hookType,
  converterConfig,
}: {
  h: Record<string, unknown>;
  rawEntry: ToolMatcherEntry;
  hookType: HookType;
  converterConfig: ToolHooksConverterConfig;
}): string | undefined {
  for (const { field, value } of definingFields({ h, rawEntry, hookType, converterConfig })) {
    if (value === undefined || satisfiesCanonicalField({ value, canonical: field })) {
      continue;
    }
    return (
      `Skipping a hook while importing: its "${field}" (${quoteHookFieldForWarning({ field, value })}) is unusable — ` +
      `${describeScalarConstraint({ canonical: field, value })} Keeping the hook without it would ` +
      `change what it does, so the whole hook is skipped.`
    );
  }
  return undefined;
}

/**
 * Convert a single tool matcher entry into canonical hook definitions.
 */
function toolMatcherEntryToCanonical({
  rawEntry,
  eventName,
  converterConfig,
  warn,
}: {
  rawEntry: ToolMatcherEntry;
  /** The canonical event the entry belongs to. */
  eventName: string;
  converterConfig: ToolHooksConverterConfig;
  warn?: (message: string) => void;
}): HooksConfig["hooks"][string] {
  const hookDefs = rawEntry.hooks ?? [];
  const groupSkipReason = describeGroupSkipReason({ rawEntry, eventName, converterConfig });
  if (groupSkipReason !== undefined) {
    warn?.(groupSkipReason);
    return [];
  }
  warnDroppedGroupFields({ rawEntry, eventName, converterConfig, warn });
  const definitions: HooksConfig["hooks"][string] = [];
  for (const h of hookDefs) {
    const hookType = resolveImportedHookType({ value: h.type, converterConfig });
    const skipReason = describeHookSkipReason({ h, rawEntry, hookType, converterConfig });
    if (skipReason !== undefined) {
      warn?.(skipReason);
      continue;
    }
    definitions.push(toolHookToCanonical({ h, rawEntry, eventName, converterConfig, warn }));
  }
  return definitions;
}

/**
 * Assemble the canonical hooks config a tool importer writes to
 * `.rulesync/hooks.jsonc`.
 *
 * The top-level `hooks` record only accepts canonical event names, so any
 * imported native event key without a canonical mapping is moved under the
 * importing tool's own override block (`<overrideKey>.hooks`), whose keys stay
 * lenient. This mirrors the generate direction — override blocks pass
 * tool-native keys through verbatim — so documented native triggers (e.g.
 * kiro-ide's `PostFileSave`) survive an import → generate round-trip instead
 * of failing canonical validation.
 *
 * An event key named `__proto__`, `constructor` or `prototype` is dropped with
 * a warning: no tool documents such an event, and carrying it into
 * `.rulesync/hooks.jsonc` would make the next `generate` fail the
 * prototype-pollution key validation.
 */
export function buildImportedHooksConfig({
  hooks,
  overrideKey,
  version = 1,
  extraOverride,
  logger,
}: {
  hooks: HooksConfig["hooks"];
  overrideKey: string;
  version?: number;
  extraOverride?: Record<string, unknown>;
  logger?: Logger;
}): HooksConfig {
  const canonical: HooksConfig["hooks"] = {};
  const native: HooksConfig["hooks"] = {};
  for (const [event, defs] of Object.entries(hooks)) {
    if (isPrototypePollutionKey(event)) {
      logger?.warn(
        `Skipping imported ${overrideKey} hooks event ${quoteValueForWarning(event)}: reserved key names cannot be used as hook events.`,
      );
      continue;
    }
    if (isHookEvent(event)) {
      canonical[event] = defs;
    } else {
      native[event] = defs;
    }
  }
  const override: Record<string, unknown> = { ...extraOverride };
  if (Object.keys(native).length > 0) {
    override.hooks = native;
  }
  const config: HooksConfig = { version, hooks: canonical };
  if (Object.keys(override).length > 0) {
    (config as Record<string, unknown>)[overrideKey] = override;
  }
  return config;
}

/**
 * Whether the tool reads `event`, a canonical event name with no entry in
 * `toolToCanonicalEventNames`, under that very name: it supports the event and
 * has no native spelling of its own for it, so generate writes it verbatim.
 */
function isVerbatimNativeEvent({
  event,
  converterConfig,
}: {
  event: HookEvent;
  converterConfig: ToolHooksConverterConfig;
}): boolean {
  return (
    converterConfig.supportedEvents.includes(event) &&
    !Object.hasOwn(converterConfig.canonicalToToolEventNames, event)
  );
}

/**
 * Rewrite an imported group's list-form `matcher` (`["a", "b"]`) as the regex
 * alternation `"a|b"` for a tool that sets
 * {@link ToolHooksConverterConfig.importsListMatcher}, with a warning.
 *
 * Returns `undefined` (after warning) when the list cannot be joined safely:
 * an empty list, an item that is not a valid regex on its own (`"*"`, an
 * unbalanced `"("`) or a join that does not compile, or a join that matches
 * every tool name (an empty item, `".*"`). Importing those would change or widen what the hook selects, so the
 * group is skipped instead. Any other entry is returned unchanged.
 */
function normalizeImportedListMatcher({
  entry,
  toolEventName,
  converterConfig,
  warn,
}: {
  entry: unknown;
  toolEventName: string;
  converterConfig: ToolHooksConverterConfig;
  warn: (message: string) => void;
}): unknown {
  if (!converterConfig.importsListMatcher || !isPlainObject(entry)) return entry;
  const { matcher } = entry;
  if (!isStringArray(matcher)) return entry;
  const joined = matcher.join("|");
  const skipReason =
    matcher.length === 0
      ? "is empty"
      : !matcher.every(isValidRegex) || !isValidRegex(joined)
        ? "does not join into a valid regex"
        : new RegExp(joined).test("")
          ? "would match every tool"
          : undefined;
  if (skipReason !== undefined) {
    warn(
      `Skipping an imported ${quoteValueForWarning(toolEventName)} hook group: its list matcher ${quoteValueForWarning(matcher)} ${skipReason}.`,
    );
    return undefined;
  }
  warn(
    `Imported the list matcher ${quoteValueForWarning(matcher)} on a ${quoteValueForWarning(toolEventName)} hook group as the regex ${quoteValueForWarning(joined)}; check that it still selects the same tools.`,
  );
  return { ...entry, matcher: joined };
}

function isValidRegex(pattern: string): boolean {
  try {
    new RegExp(pattern);
    return true;
  } catch {
    return false;
  }
}

/**
 * Why an imported matcher group is skipped as malformed, for a warning, or
 * `undefined` when there is nothing worth reporting (a well-formed group, or a
 * value that is not a group at all).
 */
function describeMalformedMatcherEntry({
  entry,
  toolEventName,
}: {
  entry: unknown;
  toolEventName: string;
}): string | undefined {
  if (!isPlainObject(entry) || !("matcher" in entry) || typeof entry.matcher === "string") {
    return undefined;
  }
  return `Skipping an imported ${quoteValueForWarning(toolEventName)} hook group: its matcher is not a string, so Rulesync cannot tell which tools it covers.`;
}

/**
 * Convert tool-specific hooks back to canonical format (shared by Claude and Factory Droid).
 * Reverses event name mapping and strips the project directory variable from commands.
 *
 * A native key with no mapping keeps its name, except one spelled like a
 * canonical event that the tool does not read under that name (camelCase
 * `preToolUse` in a Goose file, where Goose reads only `PreToolUse`). The tool
 * ignores such a key, so it is skipped with a warning: in the canonical block
 * the next `generate` would activate it for every tool, and in the tool's
 * override block it would replace the tool's real event of the same canonical
 * name.
 *
 * Note: This function does not strip matchers for noMatcherEvents. Tools themselves never produce
 * matchers on these events, so stripping is unnecessary on import. If a manually edited config
 * includes a matcher on such an event, it will be preserved in canonical format but dropped
 * on the next export (with a warning).
 */
export function toolHooksToCanonical({
  hooks,
  converterConfig,
  logger,
}: {
  hooks: unknown;
  converterConfig: ToolHooksConverterConfig;
  logger?: Logger;
}): HooksConfig["hooks"] {
  if (hooks === null || hooks === undefined || typeof hooks !== "object") {
    return {};
  }
  // One sentence per distinct problem, however many hooks repeat it: a matcher
  // belongs to a whole group, so its message would otherwise be printed once
  // per hook in that group.
  const warn = warnOnce(logger);
  const canonical: HooksConfig["hooks"] = {};
  for (const [toolEventName, matcherEntries] of Object.entries(hooks)) {
    const mappedEventName = lookupOwn({
      record: converterConfig.toolToCanonicalEventNames,
      key: toolEventName,
    });
    if (
      mappedEventName === undefined &&
      isHookEvent(toolEventName) &&
      !isVerbatimNativeEvent({ event: toolEventName, converterConfig })
    ) {
      warn(
        `Skipping imported hooks event ${quoteValueForWarning(toolEventName)}: the tool does not read an event by that name, and importing it would turn it into the active canonical event of the same name.`,
      );
      continue;
    }
    const eventName = mappedEventName ?? toolEventName;
    if (!Array.isArray(matcherEntries)) continue;
    const defs: HooksConfig["hooks"][string] = [];
    for (const entry of matcherEntries) {
      const rawEntry = normalizeImportedListMatcher({
        entry,
        toolEventName,
        converterConfig,
        warn,
      });
      if (rawEntry === undefined) continue;
      if (!isToolMatcherEntry(rawEntry)) {
        const reason = describeMalformedMatcherEntry({ entry: rawEntry, toolEventName });
        if (reason !== undefined) warn(reason);
        continue;
      }
      defs.push(...toolMatcherEntryToCanonical({ rawEntry, eventName, converterConfig, warn }));
    }
    if (defs.length > 0) {
      // Append rather than assign: a tool can expose two native names for one
      // canonical event (Devin's `PostCompaction` and `PostCompact`), and both
      // keys' hooks must survive the import.
      const existing = Object.hasOwn(canonical, eventName) ? canonical[eventName] : undefined;
      canonical[eventName] = existing ? [...existing, ...defs] : defs;
    }
  }
  return canonical;
}
