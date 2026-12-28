import { join } from "node:path";

import { KIRO_IDE_HOOKS_DIR_PATH, KIRO_IDE_HOOKS_FILE_NAME } from "../../constants/kiro-paths.js";
import type {
  HookConfirm,
  HookDefinition,
  HookSessionTypes,
  HooksConfig,
} from "../../types/hooks.js";
import {
  CANONICAL_TO_KIRO_IDE_EVENT_NAMES,
  HookConfirmSchema,
  HookSessionTypesSchema,
  KIRO_IDE_HOOK_EVENTS,
  KIRO_IDE_TO_CANONICAL_EVENT_NAMES,
  KIRO_LEGACY_TO_KIRO_IDE_TRIGGER_NAMES,
  safeString,
} from "../../types/hooks.js";
import type { ToolTarget } from "../../types/tool-targets.js";
import { blankBom } from "../../utils/jsonc.js";
import { getKiroRelativeDirPath, getKiroRulesyncOutputRoot } from "../../utils/kiro.js";
import type { Logger } from "../../utils/logger.js";
import { lookupOwn } from "../../utils/own-lookup.js";
import {
  isPrototypePollutionKey,
  omitPrototypePollutionKeysDeep,
} from "../../utils/prototype-pollution.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";
import { isRecord } from "../../utils/type-guards.js";
import * as v from "../../utils/valibot.js";
import {
  fromKiroMatcher,
  type KiroMatchedHook,
  settleDoubledHooks,
  toKiroMatchers,
} from "./kiro-hook-matchers.js";
import type { RulesyncHooks } from "./rulesync-hooks.js";
import { buildImportedHooksConfig } from "./tool-hooks-converter.js";
import {
  ToolHooks,
  type ToolHooksFromRulesyncHooksParams,
  type ToolHooksSettablePaths,
} from "./tool-hooks.js";

/**
 * One hook entry inside the Kiro IDE v1 `hooks` array.
 *
 * `v.looseObject` keeps unknown fields added by future Kiro IDE versions, so
 * imports do not drop data they do not yet understand.
 * @see https://kiro.dev/docs/hooks/types/
 */
const KiroIdeHookActionSchema = v.union([
  v.looseObject({ type: v.literal("command"), command: v.optional(safeString) }),
  v.looseObject({ type: v.literal("agent"), prompt: v.optional(safeString) }),
]);

const KiroIdeHookEntrySchema = v.looseObject({
  name: v.optional(v.string()),
  description: v.optional(v.string()),
  trigger: v.optional(v.string()),
  // A regex or selector string, or `{ "session_type": [...] }` on the session
  // triggers. Any other value is accepted here and handled per entry on import,
  // so that one entry never fails the whole file.
  matcher: v.optional(v.unknown()),
  action: v.optional(KiroIdeHookActionSchema),
  timeout: v.optional(v.number()),
  enabled: v.optional(v.boolean()),
  // Confirmation prompt for `Stop`-trigger command hooks (with its optional
  // nested `confirmCommand`); see `HookDefinitionSchema.confirm`. Passed
  // through verbatim in both directions.
  confirm: v.optional(HookConfirmSchema),
});

const KiroIdeHooksFileSchema = v.looseObject({
  version: v.optional(v.string()),
  // Read one by one, so that a hook rulesync cannot hold does not take the
  // others with it (see `parseKiroIdeHookEntries`).
  hooks: v.optional(v.array(v.unknown())),
});

type KiroIdeHookEntry = v.InferOutput<typeof KiroIdeHookEntrySchema>;

/**
 * Triggers on which Kiro runs only `command` actions.
 * @see https://kiro.dev/docs/hooks/types/#permission-request
 */
const KIRO_COMMAND_ONLY_TRIGGERS: ReadonlySet<string> = new Set(["PermissionRequest"]);

/**
 * Triggers only Kiro CLI V3 runs: the kiro.dev availability table marks
 * `SessionEnd` and `SubagentStop` unsupported in the IDE. They stay in the
 * shared file (see {@link KIRO_IDE_HOOK_EVENTS}), so the `kiro-ide` target
 * warns instead of skipping them.
 * @see https://kiro.dev/docs/hooks/types/
 */
const KIRO_CLI_ONLY_TRIGGERS: ReadonlySet<string> = new Set(["SessionEnd", "SubagentStop"]);

/**
 * Whether an imported entry is an `agent` action on a command-only trigger
 * (Kiro also accepts the camelCase `permissionRequest` spelling). Kiro never
 * runs such a hook, so importing it would hand other targets an LLM
 * permission hook the user never had in effect.
 */
function isAgentActionOnCommandOnlyTrigger(entry: KiroIdeHookEntry): boolean {
  if (entry.action?.type !== "agent" || entry.trigger === undefined) return false;
  return KIRO_COMMAND_ONLY_TRIGGERS.has(triggerOf(entry.trigger));
}

/** A trigger's v1 name; Kiro also accepts the canonical camelCase spelling. */
function triggerOf(trigger: string): string {
  return lookupOwn({ record: CANONICAL_TO_KIRO_IDE_EVENT_NAMES, key: trigger }) ?? trigger;
}

/**
 * Drop `prompt` definitions on a {@link KIRO_COMMAND_ONLY_TRIGGERS} trigger with
 * a warning, rather than writing an `agent` action Kiro never runs.
 */
function dropPromptHooksOnCommandOnlyTrigger(
  trigger: string,
  definitions: HooksConfig["hooks"][string],
  logger?: Logger,
): HooksConfig["hooks"][string] {
  if (!KIRO_COMMAND_ONLY_TRIGGERS.has(trigger)) return definitions;
  return definitions.filter((def) => {
    if (def.type !== "prompt") return true;
    logger?.warn(
      `Skipped a prompt hook on Kiro's "${trigger}" trigger: Kiro runs only command actions on it.`,
    );
    return false;
  });
}

/**
 * Triggers whose `matcher` may be a `{ "session_type": [...] }` object (Kiro
 * CLI 3.12.0+, Kiro IDE 1.7.76+). Without one, such a hook runs in main
 * sessions only, and "a string matcher does not change which sessions these
 * Hooks run in". `AgentSpawn` / `agentSpawn` are the CLI 2.x names Kiro CLI V3
 * still accepts for `SessionStart`.
 * @see https://kiro.dev/docs/hooks/types/#select-sessions-for-session-start-and-session-end-hooks
 */
const KIRO_SESSION_TRIGGERS: ReadonlySet<string> = new Set([
  "SessionStart",
  "SessionEnd",
  "AgentSpawn",
  "agentSpawn",
]);

/** The canonical session events, which an import may have to move to `kiro.hooks`. */
const SESSION_EVENTS = ["sessionStart", "sessionEnd"] as const;

/**
 * Compaction triggers whose `matcher` only Kiro CLI documents. From CLI 3.9.0
 * it is a regex on the compaction reason (`manual`, `auto`, `overflow` or
 * `model_handoff`; Claude Code's `manual` / `auto` values carry over), and
 * earlier CLI versions ignore it. The IDE docs give no matcher semantics for
 * these triggers, so the matcher is kept in the shared file and the `kiro-ide`
 * target warns about it.
 * @see https://kiro.dev/docs/hooks/types/
 */
const KIRO_CLI_MATCHER_ONLY_TRIGGERS: ReadonlySet<string> = new Set(["PreCompact", "PostCompact"]);

/**
 * Build the Kiro IDE hook entries for a single canonical event's definitions.
 *
 * `command`-type definitions become `{ type: "command", command }` actions and
 * `prompt`-type definitions become `{ type: "agent", prompt }` actions. Other
 * types are skipped (the {@link import("./hooks-processor.js").HooksProcessor}
 * already warns about unsupported types). A definition whose matcher lists
 * several names may become more than one entry (see {@link toKiroMatchers}).
 */
function buildKiroIdeEntriesForEvent(
  trigger: string,
  definitions: HooksConfig["hooks"][string],
  logger?: Logger,
): KiroMatchedHook<KiroIdeHookEntry>[] {
  const entries: KiroMatchedHook<KiroIdeHookEntry>[] = [];
  for (const def of definitions) {
    const type = def.type ?? "command";

    let action: KiroIdeHookEntry["action"];
    if (type === "command") {
      if (def.command === undefined) continue;
      action = { type: "command", command: def.command };
    } else if (type === "prompt") {
      if (def.prompt === undefined) continue;
      action = { type: "agent", prompt: def.prompt };
    } else {
      continue;
    }

    const authored = buildKiroMatcher({ trigger, def, logger });
    const matchers =
      typeof authored === "string"
        ? toKiroMatchers({ matcher: authored, trigger, warn: (message) => logger?.warn(message) })
        : [authored];
    for (const matcher of matchers) {
      const settings = {
        action,
        // Kiro IDE timeout is expressed in seconds; `0` explicitly disables it.
        // Emit any non-negative timeout (including `0`) so the value round-trips.
        ...(def.timeout !== undefined &&
          def.timeout !== null &&
          def.timeout >= 0 && { timeout: def.timeout }),
        // Kiro defaults `enabled` to `true`; an imported `enabled: false` is
        // preserved so regenerating does not silently reactivate the hook.
        enabled: def.enabled ?? true,
        ...(def.confirm !== undefined && { confirm: def.confirm }),
      };
      entries.push({
        trigger,
        matcher: typeof matcher === "string" ? matcher : undefined,
        action: JSON.stringify([action, settings.enabled]),
        rewritten: matcher !== authored,
        entry: {
          // `name` is required by Kiro for telemetry; fall back to the trigger name.
          name: def.name ?? trigger,
          ...(def.description !== undefined &&
            def.description !== null && { description: def.description }),
          trigger,
          ...(matcher !== undefined && { matcher }),
          ...settings,
        },
      });
    }
  }
  return entries;
}

/**
 * The `matcher` of a Kiro entry: the canonical string (not yet rewritten for
 * Kiro), or the `session_type`
 * object for `sessionTypes` on a session trigger. Warns about what Kiro does
 * not apply: `sessionTypes` on another trigger, and a string matcher on a
 * session trigger (still written, as before, unless `sessionTypes` takes its
 * place).
 */
function buildKiroMatcher({
  trigger,
  def,
  logger,
}: {
  trigger: string;
  def: HookDefinition;
  logger?: Logger;
}): KiroIdeHookEntry["matcher"] {
  const isSessionTrigger = KIRO_SESSION_TRIGGERS.has(trigger);
  if (def.sessionTypes !== undefined && isSessionTrigger) {
    if (def.matcher) {
      logger?.warn(
        `Dropped the string matcher ${quoteValueForWarning(def.matcher)} of a hook on Kiro's "${trigger}" trigger: "sessionTypes" is written as its matcher instead, and Kiro ignores a string there.`,
      );
    }
    return { session_type: def.sessionTypes };
  }
  if (def.sessionTypes !== undefined) {
    logger?.warn(
      `Dropped "sessionTypes" from a hook on Kiro's "${trigger}" trigger: Kiro selects sessions only on SessionStart and SessionEnd hooks.`,
    );
  }
  if (def.matcher === undefined || def.matcher === null || def.matcher === "") return undefined;
  if (isSessionTrigger && def.matcher !== "*") {
    logger?.warn(
      `Kiro ignores the string matcher ${quoteValueForWarning(def.matcher)} on its "${trigger}" trigger, so the hook runs in every main session. To choose the session types, set "sessionTypes" on the hook under "${KIRO_HOOKS_OVERRIDE_KEY}.hooks".`,
    );
  }
  return def.matcher;
}

/**
 * Read the `matcher` of an imported entry back into canonical fields, or
 * `undefined` (after a warning) when the entry must be skipped: importing a
 * hook without a matcher it had would make it run more often than it did.
 */
function readKiroMatcher({
  entry,
  trigger,
  logger,
}: {
  entry: KiroIdeHookEntry;
  trigger: string;
  logger?: Logger;
}): Pick<HookDefinition, "matcher" | "sessionTypes"> | undefined {
  const { matcher } = entry;
  if (matcher === undefined || matcher === null || matcher === "") return {};
  if (typeof matcher === "string") return { matcher: fromKiroMatcher({ matcher, trigger }) };
  const sessionTypes = readSessionTypes(matcher);
  if (KIRO_SESSION_TRIGGERS.has(trigger) && sessionTypes !== undefined) return { sessionTypes };
  logger?.warn(
    `Skipped a hook on Kiro's "${trigger}" trigger: its matcher ${quoteValueForWarning(matcher)} is not one Rulesync can read. ` +
      `Only SessionStart and SessionEnd take an object, {"session_type": [...]} with "main", "subagent" and "workflow_step", and Kiro skips every hook in a file with an invalid session type.`,
  );
  return undefined;
}

/** The values of a `{ "session_type": "main" | ["main", ...] }` matcher, if it is one. */
function readSessionTypes(matcher: unknown): HookSessionTypes | undefined {
  if (!isRecord(matcher) || Object.keys(matcher).some((key) => key !== "session_type")) {
    return undefined;
  }
  const { session_type: value } = matcher;
  const result = v.safeParse(HookSessionTypesSchema, Array.isArray(value) ? value : [value]);
  return result.success ? result.data : undefined;
}

/**
 * Move the hooks of a session event that selects session types to the shared
 * `kiro.hooks` block. Every other tool runs a session hook in its main
 * sessions and has no such field, so the shared block keeps, without the
 * field, only the hooks that run in Kiro's main sessions; the override
 * replaces the event for Kiro, so it holds all of them.
 */
function moveSessionTypesToOverride(config: HooksConfig): HooksConfig {
  const hooks = { ...config.hooks };
  const overrideHooks = { ...config[KIRO_HOOKS_OVERRIDE_KEY]?.hooks };
  for (const event of SESSION_EVENTS) {
    const definitions = hooks[event];
    if (!definitions?.some(({ sessionTypes }) => sessionTypes !== undefined)) continue;
    overrideHooks[event] = definitions;
    const shared = definitions
      .filter(({ sessionTypes }) => sessionTypes === undefined || sessionTypes.includes("main"))
      .map(({ sessionTypes: _sessionTypes, ...definition }) => definition);
    if (shared.length > 0) hooks[event] = shared;
    else delete hooks[event];
  }
  if (Object.keys(overrideHooks).length === 0) return config;
  return {
    ...config,
    hooks,
    [KIRO_HOOKS_OVERRIDE_KEY]: { ...config[KIRO_HOOKS_OVERRIDE_KEY], hooks: overrideHooks },
  };
}

/**
 * The single `HooksConfig` key every Kiro target reads its tool-specific
 * overrides from.
 *
 * `kiro-ide` and `kiro-cli` write the same `.kiro/hooks/rulesync.json` at both
 * scopes, so per-target override blocks would make that one file's content
 * depend on generation order (last writer wins). All Kiro variants therefore
 * share the `kiro` block — the same resolution the Kiro MCP and permissions
 * wiring already use for the file they share.
 */
export const KIRO_HOOKS_OVERRIDE_KEY = "kiro";

/**
 * Override keys a user might reach for that nothing reads, mapped to the key
 * that is actually read.
 */
const KIRO_HOOKS_IGNORED_OVERRIDE_KEYS = ["kiro-ide", "kiro-cli"] as const;

function canonicalToKiroIdeHooks(config: HooksConfig, logger?: Logger): KiroIdeHookEntry[] {
  const kiroIdeSupported: Set<string> = new Set(KIRO_IDE_HOOK_EVENTS);
  const sharedHooks: HooksConfig["hooks"] = {};
  for (const [event, defs] of Object.entries(config.hooks)) {
    if (kiroIdeSupported.has(event)) {
      sharedHooks[event] = defs;
    }
  }
  const effectiveHooks: HooksConfig["hooks"] = {
    ...sharedHooks,
    // Tool-specific overrides bypass the KIRO_IDE_HOOK_EVENTS filter by design:
    // users targeting Kiro directly may reference triggers such as
    // `PostFileSave` or `PreTaskExec`, which pass through unchanged.
    ...config[KIRO_HOOKS_OVERRIDE_KEY]?.hooks,
  };

  const entries: KiroMatchedHook<KiroIdeHookEntry>[] = [];
  for (const [eventName, definitions] of Object.entries(effectiveHooks)) {
    // The shared `kiro` block is also read by the deprecated alias, whose
    // format spells the same events differently (`agentSpawn`, `fileEdited`,
    // …). Those spellings are translated to their v1 trigger rather than
    // emitted verbatim, which would write a trigger this format does not
    // define. Anything else still passes through unchanged.
    const trigger =
      lookupOwn({ record: CANONICAL_TO_KIRO_IDE_EVENT_NAMES, key: eventName }) ??
      lookupOwn({ record: KIRO_LEGACY_TO_KIRO_IDE_TRIGGER_NAMES, key: eventName }) ??
      eventName;
    entries.push(
      ...buildKiroIdeEntriesForEvent(
        trigger,
        dropPromptHooksOnCommandOnlyTrigger(trigger, definitions, logger),
        logger,
      ),
    );
  }
  return settleDoubledHooks({
    hooks: entries,
    format: "standalone",
    warn: (message) => logger?.warn(message),
  });
}

/**
 * Copies the optional per-hook fields (`enabled`, `confirm`) back onto the
 * canonical definition.
 */
function copyOptionalHookFields({
  entry,
  def,
}: {
  entry: KiroIdeHookEntry;
  def: HookDefinition;
}): void {
  // Only carry an explicit `false`: `true` is Kiro's default, so re-emitting
  // it would add noise to every imported hook definition.
  if (entry.enabled === false) def.enabled = false;
  // The `confirm` block is user-authored JSON read from disk: the schema already
  // refuses a literal `__proto__` own key, and `constructor` / `prototype`
  // keys (which `v.looseObject` passes through) are dropped at every depth.
  if (entry.confirm !== undefined && entry.confirm !== null) {
    def.confirm = omitPrototypePollutionKeysDeep(entry.confirm) as HookConfirm;
  }
}

/**
 * The canonical `type` plus `command` / `prompt` of an imported Kiro action, or
 * `undefined` when the action carries nothing to run.
 */
function toCanonicalAction(
  action: NonNullable<KiroIdeHookEntry["action"]>,
): HookDefinition | undefined {
  if (action.type === "command") {
    return action.command ? { type: "command", command: action.command } : undefined;
  }
  return action.prompt ? { type: "prompt", prompt: action.prompt } : undefined;
}

/**
 * The entries of an imported file rulesync can hold. One it cannot (a command
 * or a prompt over several lines, a timeout written as a string) is skipped
 * with a warning.
 */
function parseKiroIdeHookEntries({
  entries,
  filePath,
  logger,
}: {
  entries: readonly unknown[];
  filePath: string;
  logger?: Logger;
}): KiroIdeHookEntry[] {
  return entries.flatMap((entry, index) => {
    const parsed = v.safeParse(KiroIdeHookEntrySchema, entry);
    if (parsed.success) return [parsed.data];
    const name = isRecord(entry) && typeof entry.name === "string" ? entry.name : undefined;
    logger?.warn(
      `Skipped ${name === undefined ? `hook ${index + 1}` : `the hook ${quoteValueForWarning(name)}`} in ${filePath}, which Rulesync cannot import: ${parsed.error.message}. The next generate for this target writes the file without it: to keep it, put a command over several lines into a script and call that, or fix the value, and import again.`,
    );
    return [];
  });
}

function kiroIdeHooksToCanonical(
  entries: KiroIdeHookEntry[],
  logger?: Logger,
): HooksConfig["hooks"] {
  const canonical: HooksConfig["hooks"] = {};
  for (const entry of entries) {
    if (entry.trigger === undefined || entry.action === undefined) continue;
    if (isAgentActionOnCommandOnlyTrigger(entry)) {
      logger?.warn(
        `Skipped an agent hook on Kiro's "${entry.trigger}" trigger: Kiro runs only command actions on it.`,
      );
      continue;
    }
    const eventName =
      lookupOwn({ record: KIRO_IDE_TO_CANONICAL_EVENT_NAMES, key: entry.trigger }) ?? entry.trigger;
    // A crafted `trigger` (e.g. "__proto__") would otherwise make the
    // `canonical[eventName] ??= []` bracket access resolve to a prototype member
    // and throw; skip prototype-pollution keys defensively.
    if (isPrototypePollutionKey(eventName)) continue;

    const def = toCanonicalAction(entry.action);
    if (def === undefined) continue;
    if (entry.name !== undefined && entry.name !== null) def.name = entry.name;
    if (entry.description !== undefined && entry.description !== null) {
      def.description = entry.description;
    }
    const matcher = readKiroMatcher({ entry, trigger: triggerOf(entry.trigger), logger });
    if (matcher === undefined) continue;
    Object.assign(def, matcher);
    if (entry.timeout !== undefined && entry.timeout !== null) def.timeout = entry.timeout;
    copyOptionalHookFields({ entry, def });

    const list = lookupOwn({ record: canonical, key: eventName }) ?? [];
    list.push(def);
    canonical[eventName] = list;
  }
  return canonical;
}

/**
 * Hooks generator for the standalone Kiro hooks format (`.kiro/hooks/*.json`
 * v1), used by the **Kiro IDE** and, since Kiro CLI 3.0, by the CLI too.
 *
 * Kiro reads structured JSON hooks from `.kiro/hooks/` (workspace) and
 * `~/.kiro/hooks/` (user). A single file may declare multiple hooks in its
 * `hooks` array, so rulesync emits every generated hook into one
 * `rulesync.json` file per scope (`{ "version": "v1", "hooks": [ ... ] }`),
 * which keeps it within the single-file hooks architecture.
 *
 * {@link import("./kiro-cli-hooks.js").KiroCliHooks} subclasses this to write
 * the same format for the `kiro-cli` target; only the deprecated `kiro` alias
 * still writes the embedded `.kiro/agents/default.json` agent-config shape,
 * which Kiro CLI 3.0 no longer reads.
 *
 * Because both targets write the very same file, they resolve their
 * tool-specific overrides from one shared block
 * ({@link KIRO_HOOKS_OVERRIDE_KEY}) rather than per-target blocks, so
 * generating either or both targets always yields the same file.
 *
 * @see https://kiro.dev/docs/hooks/
 */
export class KiroIdeHooks extends ToolHooks {
  static getSettablePaths(options: { global?: boolean } = {}): ToolHooksSettablePaths {
    return {
      // `KIRO_HOME` relocates the Kiro CLI's global directory (see
      // `getKiroRelativeDirPath`); the Kiro IDE keeps `~/.kiro`.
      relativeDirPath: getKiroRelativeDirPath({
        toolTarget: this.getToolTarget(),
        global: options.global,
        relativeDirPath: KIRO_IDE_HOOKS_DIR_PATH,
      }),
      relativeFilePath: KIRO_IDE_HOOKS_FILE_NAME,
    };
  }

  /** The target this class writes for; the `kiro-cli` subclass narrows it. */
  protected static getToolTarget(): ToolTarget {
    return "kiro-ide";
  }

  /**
   * Whether generating this target warns about what only Kiro CLI documents:
   * the {@link KIRO_CLI_ONLY_TRIGGERS} and a matcher on a
   * {@link KIRO_CLI_MATCHER_ONLY_TRIGGERS} trigger. The `kiro-cli` subclass
   * turns it off, since the CLI runs both.
   */
  protected static warnsAboutCliOnlyTriggers(): boolean {
    return true;
  }

  protected static override getMissingFileContent(): string {
    return JSON.stringify({ version: "v1", hooks: [] }, null, 2);
  }

  protected static override getDeletionFileContent(): string {
    return JSON.stringify({ version: "v1", hooks: [] }, null, 2);
  }

  static async fromRulesyncHooks({
    outputRoot = process.cwd(),
    rulesyncHooks,
    validate = true,
    global = false,
    logger,
  }: ToolHooksFromRulesyncHooksParams & { global?: boolean }): Promise<KiroIdeHooks> {
    const paths = this.getSettablePaths({ global });
    const config = rulesyncHooks.getJson();

    // A block authored under a per-target name is not read by anything —
    // surface that instead of silently dropping the hooks in it.
    for (const ignoredKey of KIRO_HOOKS_IGNORED_OVERRIDE_KEYS) {
      if (config[ignoredKey]?.hooks === undefined) continue;
      logger?.warn(
        `The "${ignoredKey}.hooks" block in ${join(rulesyncHooks.getRelativeDirPath(), rulesyncHooks.getRelativeFilePath())} is ignored. Author it under the "${KIRO_HOOKS_OVERRIDE_KEY}.hooks" key instead: the Kiro IDE and Kiro CLI targets write the same hooks file, so they read one shared block.`,
      );
    }

    const hooks = canonicalToKiroIdeHooks(config, logger);
    if (this.warnsAboutCliOnlyTriggers()) {
      const cliOnlyTriggers = [
        ...new Set(
          hooks
            .map((entry) => entry.trigger)
            .filter((trigger) => trigger !== undefined && KIRO_CLI_ONLY_TRIGGERS.has(trigger)),
        ),
      ];
      if (cliOnlyTriggers.length > 0) {
        logger?.warn(
          `Kiro IDE does not run the CLI-only ${cliOnlyTriggers.map((trigger) => `"${trigger}"`).join(", ")} ` +
            `trigger(s). They are still written to ${join(paths.relativeDirPath, paths.relativeFilePath)}, ` +
            "which the kiro-cli target shares, and only Kiro CLI V3 runs them.",
        );
      }
      const cliMatcherTriggers = [
        ...new Set(
          hooks
            .filter(
              (entry) =>
                entry.trigger !== undefined &&
                KIRO_CLI_MATCHER_ONLY_TRIGGERS.has(entry.trigger) &&
                entry.matcher !== undefined,
            )
            .map((entry) => entry.trigger),
        ),
      ];
      if (cliMatcherTriggers.length > 0) {
        logger?.warn(
          `Kiro IDE's docs do not say whether it filters ${cliMatcherTriggers.map((trigger) => `"${trigger}"`).join(", ")} ` +
            `hooks by \`matcher\`. The matcher is still written to ${join(paths.relativeDirPath, paths.relativeFilePath)}, ` +
            "which the kiro-cli target shares; Kiro CLI 3.9.0+ matches it against the compaction reason " +
            "(manual, auto, overflow or model_handoff).",
        );
      }
    }
    const fileContent = JSON.stringify({ version: "v1", hooks }, null, 2);
    return new this({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent,
      validate,
    });
  }

  toRulesyncHooks({ logger }: { logger?: Logger } = {}): RulesyncHooks {
    const parsed: v.InferOutput<typeof KiroIdeHooksFileSchema> = this.parseFileContentOrThrow({
      displayName: "Kiro IDE",
      parse: (fileContent) => v.parse(KiroIdeHooksFileSchema, JSON.parse(blankBom(fileContent))),
    });
    const entries = parseKiroIdeHookEntries({
      entries: parsed.hooks ?? [],
      filePath: join(this.getRelativeDirPath(), this.getRelativeFilePath()),
      logger,
    });
    const hooks = kiroIdeHooksToCanonical(entries, logger);
    return this.toRulesyncHooksDefault({
      outputRoot: getKiroRulesyncOutputRoot({ nativeOutputRoot: this.outputRoot }),
      fileContent: JSON.stringify(
        moveSessionTypesToOverride(
          buildImportedHooksConfig({ logger, hooks, overrideKey: KIRO_HOOKS_OVERRIDE_KEY }),
        ),
        null,
        2,
      ),
    });
  }
}
