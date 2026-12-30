import { basename, dirname } from "node:path";

import { RULESYNC_HOOKS_RELATIVE_FILE_PATH } from "../../constants/rulesync-paths.js";
import { pickLastRootWithFile } from "../../types/feature-processor.js";
import { FeatureProcessor } from "../../types/feature-processor.js";
import {
  AMP_HOOK_EVENTS,
  AMP_OVERRIDE_ONLY_HOOK_EVENTS,
  BOB_MATCHER_HOOK_EVENTS,
  BOB_NATIVE_HOOK_EVENTS,
  BOB_OPT_IN_HOOK_EVENTS,
  CODEBUDDY_MATCHER_HOOK_EVENTS,
  DSH_HOOK_EVENTS,
  DSH_MATCHER_HOOK_EVENTS,
  FREEHAND_HOOK_EVENTS,
  FREEHAND_MATCHER_HOOK_EVENTS,
  FX_MATCHER_HOOK_EVENTS,
  CODEWHALE_HOOK_EVENTS,
  CODEWHALE_MATCHER_HOOK_EVENTS,
  COPILOT_HOOK_EVENTS,
  COPILOT_MATCHER_HOOK_EVENTS,
  COPILOTCLI_HOOK_EVENTS,
  CURSOR_HOOK_EVENTS,
  DEEPAGENTS_HOOK_EVENTS,
  CLINE_HOOK_EVENTS,
  CRUSH_HOOK_EVENTS,
  GAJAECODE_HOOK_EVENTS,
  HERMESAGENT_HOOK_EVENTS,
  JCODE_HOOK_EVENTS,
  JCODE_NATIVE_ONLY_HOOK_EVENTS,
  KILO_HOOK_EVENTS,
  KIMCHI_MATCHER_HOOK_EVENTS,
  KIMI_CODE_HOOK_EVENTS,
  KIRO_HOOK_EVENTS,
  KIRO_IDE_HOOK_EVENTS,
  OPENCODE_HOOK_EVENTS,
  OPENCODE_MATCHER_HOOK_EVENTS,
  OPENCODE_V2_HOOK_EVENTS,
  OPENCODE_V2_MATCHER_HOOK_EVENTS,
  OMP_HOOK_EVENTS,
  PI_HOOK_EVENTS,
  POOL_HOOK_EVENTS,
  QWENCODE_HOOK_EVENTS,
  REASONIX_HOOK_EVENTS,
  TABNINE_HOOK_EVENTS,
  VIBE_HOOK_EVENTS,
  type HookEvent,
  type HooksConfig,
  type HookType,
  ZERO_HOOK_EVENTS,
  ZERO_MATCHER_EVENTS,
} from "../../types/hooks.js";
import type { RulesyncFile } from "../../types/rulesync-file.js";
import type { ToolFile } from "../../types/tool-file.js";
import { hooksProcessorToolTargetTuple } from "../../types/tool-target-tuples.js";
import type { ToolTarget } from "../../types/tool-targets.js";
import { stripControlCharacters } from "../../utils/control-characters.js";
import { formatError } from "../../utils/error.js";
import { isFileNotFoundError } from "../../utils/file.js";
import type { Logger } from "../../utils/logger.js";
import { lookupOwn } from "../../utils/own-lookup.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";
import { getRulesyncSourceCandidates } from "../../utils/rulesync-source-path.js";
import { reportToolLoadError } from "../../utils/tool-load-failure.js";
import { isRecord } from "../../utils/type-guards.js";
import { isPlainObject } from "../../utils/type-guards.js";
import * as v from "../../utils/valibot.js";
import { AmpHooks } from "./amp-hooks.js";
import {
  ANTIGRAVITY_CONVERTER_CONFIG,
  AntigravityCliHooks,
  AntigravityIdeHooks,
} from "./antigravity-hooks.js";
import {
  ANTIGRAVITY_PLUGIN_PORTABLE_HOOKS_NOTE,
  AntigravityPluginHooks,
} from "./antigravity-plugin-hooks.js";
import { AUGMENTCODE_CONVERTER_CONFIG, AugmentcodeHooks } from "./augmentcode-hooks.js";
import {
  AUGMENTCODE_PLUGIN_CONVERTER_CONFIG,
  AugmentcodePluginHooks,
} from "./augmentcode-plugin-hooks.js";
import { BobHooks } from "./bob-hooks.js";
import { ClaudecodeHooks } from "./claudecode-hooks.js";
import { ClaudecodePluginHooks } from "./claudecode-plugin-hooks.js";
import { ClineHooks } from "./cline-hooks.js";
import { CodebuddyHooks } from "./codebuddy-hooks.js";
import { CodebuffHooks } from "./codebuff-hooks.js";
import { CodewhaleHooks, normalizeCodewhaleOverrideEventKeys } from "./codewhale-hooks.js";
import { CODEXCLI_CONVERTER_CONFIG, CodexcliHooks } from "./codexcli-hooks.js";
import { CodexcliPluginHooks } from "./codexcli-plugin-hooks.js";
import { COMMANDCODE_CONVERTER_CONFIG, CommandcodeHooks } from "./commandcode-hooks.js";
import { ContinueHooks } from "./continue-hooks.js";
import { CopilotHooks } from "./copilot-hooks.js";
import { CopilotcliHooks } from "./copilotcli-hooks.js";
import { CopilotcliPluginHooks } from "./copilotcli-plugin-hooks.js";
import { CortexcodeHooks } from "./cortexcode-hooks.js";
import { CrushHooks } from "./crush-hooks.js";
import { CursorHooks } from "./cursor-hooks.js";
import { DeepagentsHooks } from "./deepagents-hooks.js";
import { DeepcodeHooks } from "./deepcode-hooks.js";
import { DEVIN_CONVERTER_CONFIG, DevinHooks } from "./devin-hooks.js";
import { DevinPluginHooks } from "./devin-plugin-hooks.js";
import { DshHooks } from "./dsh-hooks.js";
import { FACTORYDROID_CONVERTER_CONFIG, FactorydroidHooks } from "./factorydroid-hooks.js";
import { FreehandHooks } from "./freehand-hooks.js";
import { FxHooks } from "./fx-hooks.js";
import { GajaecodeHooks } from "./gajaecode-hooks.js";
import { GITLABDUO_CONVERTER_CONFIG, GitlabduoHooks } from "./gitlabduo-hooks.js";
import { GOOSE_CONVERTER_CONFIG, GooseHooks } from "./goose-hooks.js";
import { GROKBUILD_CONVERTER_CONFIG, GrokbuildHooks } from "./grokbuild-hooks.js";
import { HermesagentHooks } from "./hermesagent-hooks.js";
import {
  isExecFormHook,
  needsShellDespiteArgs,
  startsWithTildeDespiteArgs,
  withArgsInCommandLine,
} from "./hook-args-command.js";
import { JcodeHooks } from "./jcode-hooks.js";
import { JUNIE_CONVERTER_CONFIG, JunieHooks } from "./junie-hooks.js";
import { KiloHooks } from "./kilo-hooks.js";
import { KimchiHooks } from "./kimchi-hooks.js";
import { KimiCodeHooks } from "./kimi-code-hooks.js";
import { KimiCodePluginHooks } from "./kimi-code-plugin-hooks.js";
import { KiroCliHooks } from "./kiro-cli-hooks.js";
import { KiroHooks } from "./kiro-hooks.js";
import { KIRO_HOOKS_OVERRIDE_KEY, KiroIdeHooks } from "./kiro-ide-hooks.js";
import { LETTACODE_CONVERTER_CONFIG, LettacodeHooks } from "./lettacode-hooks.js";
import { MimocodeHooks } from "./mimocode-hooks.js";
import { OmpHooks } from "./omp-hooks.js";
import { OPENBITFUN_CONVERTER_CONFIG, OpenbitfunHooks } from "./openbitfun-hooks.js";
import { OpencodeHooks } from "./opencode-hooks.js";
import { Opencodev1Hooks } from "./opencodev1-hooks.js";
import { OPENHANDS_CONVERTER_CONFIG, OpenhandsHooks } from "./openhands-hooks.js";
import { PiHooks } from "./pi-hooks.js";
import { PoolHooks } from "./pool-hooks.js";
import { QoderHooks } from "./qoder-hooks.js";
import { QodercnHooks } from "./qodercn-hooks.js";
import { QwencodeHooks } from "./qwencode-hooks.js";
import { ReasonixHooks } from "./reasonix-hooks.js";
import { RulesyncHooks } from "./rulesync-hooks.js";
import { TabnineHooks } from "./tabnine-hooks.js";
import {
  canonicalizeOverrideEventNames,
  isUnsupportedCanonicalOverrideEvent,
  type ToolHooksConverterConfig,
} from "./tool-hooks-converter.js";
import type {
  ToolHooksForDeletionParams,
  ToolHooksFromFileParams,
  ToolHooksFromRulesyncHooksParams,
} from "./tool-hooks.js";
import { ToolHooks } from "./tool-hooks.js";
import { TraeHooks } from "./trae-hooks.js";
import { VibeHooks } from "./vibe-hooks.js";
import { VibePluginHooks } from "./vibe-plugin-hooks.js";
import { ZCODE_CONVERTER_CONFIG, ZcodeHooks } from "./zcode-hooks.js";
import { ZCODE_PLUGIN_CONVERTER_CONFIG, ZcodePluginHooks } from "./zcode-plugin-hooks.js";
import { ZeroHooks } from "./zero-hooks.js";

export type HooksProcessorToolTarget = (typeof hooksProcessorToolTargetTuple)[number];

export const HooksProcessorToolTargetSchema = v.picklist(hooksProcessorToolTargetTuple);

type ToolHooksFactory = {
  class: {
    fromRulesyncHooks(
      params: ToolHooksFromRulesyncHooksParams & { global?: boolean },
    ): ToolHooks | Promise<ToolHooks>;
    fromFile(params: ToolHooksFromFileParams): Promise<ToolHooks>;
    forDeletion(params: ToolHooksForDeletionParams): ToolHooks;
    /**
     * Whether unowned handlers are kept when `preserveUnownedHooks` is unset.
     * Every real class inherits it from `ToolHooks`; optional for test stand-ins.
     */
    preservesUnownedByDefault?: () => boolean;
    getSettablePaths(options?: { global?: boolean }): {
      relativeDirPath: string;
      relativeFilePath: string;
    };
    getAuxiliaryFiles: (params: {
      outputRoot?: string;
      global?: boolean;
      /** The instance just built, for adapters whose extra files derive from it. */
      toolHooks?: ToolHooks;
      logger?: Logger;
    }) => ToolFile[] | Promise<ToolFile[]>;
    /**
     * Extra files the deletion sweep may remove. Deliberately separate from
     * {@link getAuxiliaryFiles}: several adapters return a shared, user-owned
     * config file there (Codex CLI's `config.toml`), which must never become a
     * deletion candidate.
     */
    getDeletableAuxiliaryFiles: (params: {
      outputRoot?: string;
      global?: boolean;
      logger?: Logger;
    }) => ToolFile[] | Promise<ToolFile[]>;
  };
  meta: {
    supportsProject: boolean;
    supportsGlobal: boolean;
    supportsImport: boolean;
  };
  supportedEvents: readonly HookEvent[];
  supportedHookTypes: readonly HookType[];
  supportsMatcher: boolean;
  matcherEvents?: readonly HookEvent[];
  /**
   * When true, the adapter silently drops keys in the tool-specific override
   * block (`config[target].hooks`) that are not in `supportedEvents`, so the
   * processor reports them as skipped. By default override-block keys are
   * left alone: most adapters emit them verbatim (native event names an
   * import filed there, forward-compatible triggers), and the adapters that
   * filter the block themselves already report what they drop.
   */
  dropsUnknownOverrideEvents?: boolean;
  /**
   * Native event names with no canonical equivalent that the adapter emits
   * when they appear in the tool-specific override block, so they are not
   * reported as skipped there. The shared `hooks` record rejects them at
   * schema level.
   */
  overrideOnlyEvents?: readonly string[];
  /**
   * The tool's native event names mapped to their canonical events, for an
   * adapter built on the shared hooks converter (see
   * {@link converterCapabilities}). Such an adapter writes a native
   * override-block key Rulesync does not know verbatim with its `matcher`, so
   * the "Skipped matcher hook(s)" check reads a native name listed here as its
   * canonical event (an ignored matcher on `UserPromptSubmit` is still
   * reported), and leaves out any other key outside `supportedEvents` and
   * `overrideOnlyEvents`: its matcher rules are the tool's, not the target's.
   * It drops a canonical name of an event the tool does not have. An adapter
   * that also sets `dropsUnknownOverrideEvents` emits no such key at all.
   */
  toolToCanonicalEventNames?: Readonly<Record<string, string>>;
  /**
   * Rewrites the keys of the tool-specific override block the way the adapter
   * reads them (for example a native name of a mapped event read as its
   * canonical event), so the processor's warnings see the events the adapter
   * actually emits. Leaves the block unchanged when absent.
   */
  normalizeOverrideHooks?: (overrideHooks: Record<string, unknown>) => Record<string, unknown>;
  /**
   * Canonical events the tool can run but that are only written on explicit
   * opt-in through the override block, keyed to the native name to author
   * there, with a note on why. A shared-block hook on one of them is skipped
   * with that note instead of the generic "not supported" warning.
   */
  overrideOptIn?: {
    events: Readonly<Partial<Record<HookEvent, string>>>;
    note: string;
  };
  /**
   * Notes appended to the generic "not supported" warning when one of these
   * canonical events is skipped, naming the upstream route the target could
   * take but Rulesync does not write (for example another file format). Each
   * distinct note is appended once.
   */
  unsupportedEventNotes?: Readonly<Partial<Record<HookEvent, string>>>;
  /**
   * Whether the target's hooks format carries a per-hook on-disk enable flag,
   * so `enabled: false` is written rather than dropped with a warning.
   */
  supportsPerHookEnabled?: boolean;
  /** Whether the target's hooks format carries the Kiro `confirm` prompt. */
  supportsPerHookConfirm?: boolean;
  /** Whether the target's hooks format can select the session types a session hook runs in. */
  supportsPerHookSessionTypes?: boolean;
  /**
   * Whether the target forwards the per-hook `if` condition. Every other
   * target skips a definition carrying one (with a warning) instead of
   * emitting it unconditionally, because without `if` the hook would run on
   * every call its matcher selects.
   */
  supportsPerHookIf?: boolean;
  /**
   * Whether the target gets the `args` of a command hook. For every other
   * target they are written into `command` where that is safe, and the hook is
   * skipped with a warning where it is not: the bare `command` of
   * `bash guard.sh` would be a plain `bash` that reads the hook payload.
   */
  supportsPerHookArgs?: boolean;
  /**
   * Whether the target starts a command hook with `args` without replacing
   * anything in it, so a `command` that needs a shell cannot start.
   */
  startsArgsHooksVerbatim?: boolean;
  /**
   * Set where the tool is known to leave a `~` at the start of `command` as it
   * is in a hook with `args`, though it does replace variables there:
   * `"always"`, or `"non-empty"` when an empty list still goes to a shell. Not
   * set for a tool whose behavior is not known.
   */
  keepsTildeOfArgsHooks?: "always" | "non-empty";
  /** Whether the target writes the Windows-only `commandWindows` of a command hook. */
  supportsCommandWindows?: boolean;
  /**
   * Whether the target forwards the matcher-entry `when` condition (JetBrains
   * Junie). Every other target skips a definition carrying one (with a
   * warning) instead of emitting it unconditionally, because without `when`
   * the hook would run in every session rather than only where it matches.
   */
  supportsPerHookWhen?: boolean;
  /**
   * Whether the target forwards the matcher-group `commandRegex` filter
   * (Factory Droid). Every other target emits the hook without it, with a
   * warning, because the hook then runs on every command its matcher selects.
   */
  supportsCommandRegex?: boolean;
};

/**
 * Event names present in the config that the target's adapter cannot emit.
 *
 * Shared (`hooks`) keys are always checked. Override-block keys are checked
 * when the factory declares `dropsUnknownOverrideEvents`, and for an adapter
 * built on the shared converter when they are canonical names the tool does
 * not have (see `isUnsupportedCanonicalOverrideEvent`); otherwise the adapter
 * either emits them verbatim or reports its own drops, and a generic "not
 * supported" warning would be wrong or duplicated.
 */
function unsupportedEventNames(params: {
  factory: ToolHooksFactory;
  sharedHooks: Record<string, unknown>;
  effectiveHooks: Record<string, unknown>;
}): string[] {
  const { factory, sharedHooks, effectiveHooks } = params;
  const supportedEvents: Set<string> = new Set([
    ...factory.supportedEvents,
    ...(factory.overrideOnlyEvents ?? []),
  ]);
  const { toolToCanonicalEventNames } = factory;
  const eventNames = factory.dropsUnknownOverrideEvents
    ? Object.keys(effectiveHooks)
    : [
        ...Object.keys(sharedHooks),
        ...(toolToCanonicalEventNames === undefined
          ? []
          : Object.keys(effectiveHooks).filter((eventName) =>
              isUnsupportedCanonicalOverrideEvent({
                eventName,
                supportedEvents,
                toolToCanonicalEventNames,
              }),
            )),
      ];
  return [...new Set(eventNames)].filter((e) => !supportedEvents.has(e));
}

/**
 * A logger whose warnings name the tool being converted, matching the rest of
 * this processor's warnings: the shared hooks converter says what is wrong but
 * not which tool's file it is reading or writing, and one run walks them all.
 *
 * Every method delegates explicitly rather than through a prototype, so the
 * real logger keeps owning its state — a wrapper that inherited it would
 * absorb the writes `configure` and `outputJson` make.
 */
function withToolTargetPrefix({
  logger,
  toolTarget,
}: {
  logger: Logger;
  toolTarget: ToolTarget;
}): Logger {
  return {
    configure: (options) => logger.configure(options),
    get verbose() {
      return logger.verbose;
    },
    get silent() {
      return logger.silent;
    },
    get reportsWhileSilent() {
      return logger.reportsWhileSilent;
    },
    get jsonMode() {
      return logger.jsonMode;
    },
    captureData: (key, value) => logger.captureData(key, value),
    getJsonData: () => logger.getJsonData(),
    outputJson: (success, error) => logger.outputJson(success, error),
    info: (message, ...args) => logger.info(message, ...args),
    success: (message, ...args) => logger.success(message, ...args),
    warn: (message, ...args) => logger.warn(`For ${toolTarget}: ${message}`, ...args),
    error: (message, code, ...args) => logger.error(message, code, ...args),
    debug: (message, ...args) => logger.debug(message, ...args),
  };
}

function unsupportedMatcherEventNames({
  factory,
  effectiveHooks,
}: {
  factory: ToolHooksFactory;
  effectiveHooks: Record<string, unknown>;
}): string[] {
  if (factory.supportsMatcher && !factory.matcherEvents) return [];

  const matcherEvents = factory.matcherEvents ? new Set(factory.matcherEvents) : undefined;
  const declaredEvents: ReadonlySet<string> = new Set([
    ...factory.supportedEvents,
    ...(factory.overrideOnlyEvents ?? []),
  ]);
  const eventsWithMatcher = new Set<string>();
  for (const [key, definitions] of Object.entries(effectiveHooks)) {
    const nativeNames = factory.toolToCanonicalEventNames;
    // A native name of a known event is checked as that event. Any other
    // undeclared key the adapter writes verbatim keeps its matcher, and
    // whether the tool honours it there is the tool's call.
    const event = declaredEvents.has(key)
      ? key
      : nativeNames === undefined
        ? key
        : lookupOwn({ record: nativeNames, key });
    if (event === undefined) continue;
    const supportsEventMatcher =
      factory.supportsMatcher && matcherEvents?.has(event as HookEvent) === true;
    if (supportsEventMatcher) continue;

    for (const definition of definitions as Array<{ matcher?: unknown }>) {
      if (definition.matcher) eventsWithMatcher.add(key);
    }
  }
  return [...eventsWithMatcher];
}

/**
 * Targets that read their tool-scoped `{key}.hooks` override from a differently
 * named key. The two Kiro standalone-format targets write the very same
 * `.kiro/hooks/rulesync.json`, so they share the `kiro` block: a per-target
 * block would make that one file's content depend on generation order. The same
 * resolution is used by the MCP (`MCP_BLOCK_KEY_ALIASES`) and permissions
 * (`PERMISSION_OVERRIDE_KEY_ALIASES`) features for the files they share.
 */
export const HOOKS_OVERRIDE_KEY_ALIASES: Partial<Record<ToolTarget, string>> = {
  // A Claude Code plugin's hooks are Claude Code hooks, so it reads the
  // `claudecode` block; likewise for an Antigravity plugin, whose adapter
  // builds on the IDE's.
  "claudecode-plugin": "claudecode",
  "antigravity-plugin": "antigravity-ide",
  // Auggie plugin components are written in the `augmentcode` format, so the
  // packaging target reads the `augmentcode` block like its other features do.
  "augmentcode-plugin": "augmentcode",
  "kiro-cli": KIRO_HOOKS_OVERRIDE_KEY,
  "kiro-ide": KIRO_HOOKS_OVERRIDE_KEY,
  // Qoder CN writes Qoder's hook shape (and the same project settings file),
  // so it reads the `qoder` block.
  qodercn: "qoder",
  // A Copilot CLI plugin's hooks are Copilot CLI hooks, so it reads the
  // `copilotcli` block.
  "copilotcli-plugin": "copilotcli",
  // A Codex plugin's hooks are Codex hooks, so it reads the `codexcli` block.
  "codexcli-plugin": "codexcli",
  // A ZCode plugin's hooks are ZCode hooks, so it reads the `zcode` block.
  "zcode-plugin": "zcode",
  // A Vibe plugin's hooks are Vibe hooks, so it reads the `vibe` block.
  "vibe-plugin": "vibe",
  // A Devin plugin's hooks are Devin hooks, so it reads the `devin` block.
  "devin-plugin": "devin",
  // A Kimi Code plugin's hooks are Kimi Code hooks, so it reads the
  // `kimi-code` block.
  "kimi-code-plugin": "kimi-code",
};

/**
 * Warn about a hooks block authored under an alias SOURCE name (e.g.
 * `qodercn` instead of `qoder`, see {@link HOOKS_OVERRIDE_KEY_ALIASES}), which
 * nothing reads, instead of silently ignoring it. The Kiro targets warn about
 * theirs in their adapter.
 */
function warnIgnoredAliasSourceBlock({
  config,
  toolTarget,
  logger,
}: {
  config: Record<string, unknown>;
  toolTarget: ToolTarget;
  logger: Logger;
}): void {
  const overrideKey = HOOKS_OVERRIDE_KEY_ALIASES[toolTarget];
  if (
    overrideKey === undefined ||
    overrideKey === KIRO_HOOKS_OVERRIDE_KEY ||
    !isRecord(config[toolTarget])
  ) {
    return;
  }
  logger.warn(
    `The "${toolTarget}.hooks" block in ${RULESYNC_HOOKS_RELATIVE_FILE_PATH} is ignored. Author it under the "${overrideKey}.hooks" key instead (the ${toolTarget} target reads that block).`,
  );
}

/**
 * The tool-specific override block (`config[overrideKey].hooks`; empty when
 * it is not an object, which the hooks schema already rejects), with its keys
 * rewritten the way the adapter reads them when the factory declares
 * `normalizeOverrideHooks`.
 */
function overrideHooksOf({
  config,
  overrideKey,
  factory,
}: {
  config: HooksConfig;
  overrideKey: string;
  factory: ToolHooksFactory;
}): Record<string, unknown> {
  const rawOverrideHooks = (config[overrideKey] as { hooks?: unknown } | undefined)?.hooks;
  if (!isPlainObject(rawOverrideHooks)) {
    return {};
  }
  return factory.normalizeOverrideHooks
    ? factory.normalizeOverrideHooks(rawOverrideHooks)
    : rawOverrideHooks;
}

/**
 * The hooks that reach the target's file, for the warnings about what in them
 * the target cannot express. An event the target skips altogether is left out:
 * it is already reported as skipped and produces no output, so warning about
 * its hooks again would repeat or contradict that message. An adapter that is
 * not built on the shared converter and does not declare
 * `dropsUnknownOverrideEvents` skips only the shared block's events, so an
 * override key of the same name is still emitted and still checked.
 *
 * `effective` holds every emitted event with the definitions written for it
 * (an override key replaces the shared one). `canonical` holds only the
 * shared block's definitions that are emitted as they are, for the checks of
 * canonical per-hook fields: a tool-native field inside an override block is
 * passed through verbatim and honored by that tool.
 */
function emittedHooksOf(params: {
  factory: ToolHooksFactory;
  sharedHooks: HooksConfig["hooks"];
  overrideHooks: unknown;
}): { effective: Record<string, unknown[]>; canonical: HooksConfig["hooks"] } {
  const { factory, sharedHooks } = params;
  const overrideHooks = isPlainObject(params.overrideHooks) ? params.overrideHooks : {};
  const effectiveHooks: Record<string, unknown> = { ...sharedHooks, ...overrideHooks };
  const skippedEvents: ReadonlySet<string> = new Set(
    unsupportedEventNames({ factory, sharedHooks, effectiveHooks }),
  );
  const isOverridden = (event: string): boolean => Object.hasOwn(overrideHooks, event);
  const isEmitted = (event: string): boolean =>
    !skippedEvents.has(event) ||
    (!factory.dropsUnknownOverrideEvents &&
      factory.toolToCanonicalEventNames === undefined &&
      isOverridden(event));
  return {
    effective: Object.fromEntries(
      Object.entries(effectiveHooks)
        .filter(([event, defs]) => isEmitted(event) && Array.isArray(defs))
        .map(([event, defs]) => [event, defs as unknown[]]),
    ),
    canonical: Object.fromEntries(
      Object.entries(sharedHooks).filter(([event]) => isEmitted(event) && !isOverridden(event)),
    ),
  };
}

/**
 * Names the events whose emitted canonical definitions include one that
 * satisfies `predicate` (see {@link emittedHooksOf}).
 */
function emittedEventsWithHook<T>(params: {
  canonicalHooks: Record<string, T[]>;
  predicate: (def: T) => boolean;
}): string[] {
  const { canonicalHooks, predicate } = params;
  return Object.entries(canonicalHooks)
    .filter(([, defs]) => defs.some((def) => predicate(def)))
    .map(([event]) => event);
}

/**
 * The first event, in the shared `hooks` block or in a tool's override block,
 * with a definition whose `failClosed` is set to something other than a
 * boolean. Converted hooks have not met the schema, so every level is checked.
 */
function eventWithNonBooleanFailClosed(config: HooksConfig): string | undefined {
  const blocks = [
    config.hooks,
    ...Object.values(config).map((block) => isPlainObject(block) && block.hooks),
  ];
  for (const block of blocks) {
    if (!isPlainObject(block)) continue;
    for (const [eventName, defs] of Object.entries(block)) {
      const invalid =
        Array.isArray(defs) &&
        defs.some(
          (def) =>
            isPlainObject(def) &&
            def.failClosed !== undefined &&
            typeof def.failClosed !== "boolean",
        );
      if (invalid) return eventName;
    }
  }
  return undefined;
}

/**
 * The capabilities an adapter built on the shared hooks converter already
 * declares in its converter config: the events it emits, the hook types it
 * keeps, and whether it writes the per-hook `enabled` flag. Reading them from
 * there keeps the processor's skip and dropped-field warnings in step with
 * what the converter actually writes.
 */
function converterCapabilities(
  config: ToolHooksConverterConfig,
): Pick<
  ToolHooksFactory,
  | "supportedEvents"
  | "supportedHookTypes"
  | "supportsPerHookEnabled"
  | "supportsPerHookIf"
  | "supportsPerHookWhen"
  | "supportsPerHookArgs"
  | "supportsCommandRegex"
  | "toolToCanonicalEventNames"
  | "normalizeOverrideHooks"
> {
  if (!config.supportedHookTypes) {
    throw new Error("Hooks converter config must declare its supportedHookTypes");
  }
  const passesThroughEnabled = (config.booleanPassthroughFields ?? []).some(
    (field) => field.canonical === "enabled",
  );
  const passesThroughIf =
    (config.stringPassthroughFields ?? []).some((field) => field.canonical === "if") &&
    !(config.skippedWhenFields ?? []).includes("if");
  const passesThroughWhen = (config.groupPassthroughFields ?? []).some(
    (field) => field.canonical === "when",
  );
  const passesThroughArgs = (config.arrayPassthroughFields ?? []).some(
    (field) => field.canonical === "args",
  );
  const passesThroughCommandRegex = (config.groupPassthroughFields ?? []).some(
    (field) => field.canonical === "commandRegex",
  );
  return {
    supportedEvents: config.supportedEvents,
    supportedHookTypes: [...config.supportedHookTypes],
    ...(passesThroughEnabled ? { supportsPerHookEnabled: true } : {}),
    ...(passesThroughIf ? { supportsPerHookIf: true } : {}),
    ...(passesThroughWhen ? { supportsPerHookWhen: true } : {}),
    ...(passesThroughArgs ? { supportsPerHookArgs: true } : {}),
    ...(passesThroughCommandRegex ? { supportsCommandRegex: true } : {}),
    // `canonicalToToolHooks` reads a native name of a supported event as its
    // canonical event, and writes any other native override key under its own
    // name, with its matcher.
    toolToCanonicalEventNames: config.toolToCanonicalEventNames,
    normalizeOverrideHooks: (overrideHooks) =>
      canonicalizeOverrideEventNames({ overrideHooks, converterConfig: config }),
  };
}

/**
 * The factory of a Qoder-family hooks target: `qoder` and `qodercn` share the
 * converter, the event set and the matcher rules, and differ only in the user
 * settings file their class writes.
 */
function qoderHooksFactory(hooksClass: typeof QoderHooks): ToolHooksFactory {
  return {
    // Qoder hooks live under the `hooks` key of `.qoder/settings.json`
    // (project) / `~/.qoder/settings.json` (global) in the Claude-Code shape.
    // UserPromptSubmit, Stop, CwdChanged, WorktreeCreate/Remove and the
    // task/teammate events carry no matcher.
    // https://docs.qoder.com/en/cli/hooks
    class: hooksClass,
    meta: {
      supportsProject: true,
      supportsGlobal: true,
      supportsImport: true,
    },
    ...converterCapabilities(hooksClass.getConverterConfig()),
    supportsMatcher: true,
    matcherEvents: [
      "sessionStart",
      "sessionEnd",
      "preToolUse",
      "postToolUse",
      "postToolUseFailure",
      "stopFailure",
      "subagentStart",
      "subagentStop",
      "preCompact",
      "postCompact",
      "notification",
      "configChange",
      "instructionsLoaded",
      "fileChanged",
      "elicitation",
      "elicitationResult",
      "permissionRequest",
      "permissionDenied",
      "setup",
      // The matcher is the destination model of an explicit model switch.
      "preModelSwitch",
      "postModelSwitch",
      // The matcher is the request's final `reason` (`end_turn`, `abort`, …).
      "queryEnd",
    ],
  };
}

export const toolHooksFactories = new Map<HooksProcessorToolTarget, ToolHooksFactory>([
  [
    "amp",
    {
      class: AmpHooks,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        supportsImport: false,
      },
      supportedEvents: AMP_HOOK_EVENTS,
      supportedHookTypes: ["command"],
      supportsMatcher: true,
      matcherEvents: ["preToolUse", "postToolUse"],
      // The adapter only emits its own native events; unknown override-block
      // keys are dropped, so report them.
      dropsUnknownOverrideEvents: true,
      overrideOnlyEvents: AMP_OVERRIDE_ONLY_HOOK_EVENTS,
    },
  ],
  [
    "antigravity-cli",
    {
      class: AntigravityCliHooks,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        supportsImport: true,
      },
      ...converterCapabilities(ANTIGRAVITY_CONVERTER_CONFIG),
      supportsPerHookArgs: true,
      supportsMatcher: true,
    },
  ],
  [
    "antigravity-ide",
    {
      class: AntigravityIdeHooks,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        supportsImport: true,
      },
      ...converterCapabilities(ANTIGRAVITY_CONVERTER_CONFIG),
      supportsPerHookArgs: true,
      supportsMatcher: true,
    },
  ],
  [
    "antigravity-plugin",
    {
      class: AntigravityPluginHooks,
      meta: {
        supportsProject: true,
        supportsGlobal: false,
        supportsImport: true,
      },
      ...converterCapabilities(ANTIGRAVITY_CONVERTER_CONFIG),
      supportsPerHookArgs: true,
      supportsMatcher: true,
      unsupportedEventNotes: {
        beforeSubmitPrompt: ANTIGRAVITY_PLUGIN_PORTABLE_HOOKS_NOTE,
      },
    },
  ],
  [
    "cursor",
    {
      class: CursorHooks,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        supportsImport: true,
      },
      supportedEvents: CURSOR_HOOK_EVENTS,
      supportedHookTypes: ["command", "prompt"],
      supportsMatcher: true,
    },
  ],
  [
    "claudecode",
    {
      class: ClaudecodeHooks,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        supportsImport: true,
      },
      ...converterCapabilities(ClaudecodeHooks.getConverterConfig()),
      // Seen with Claude Code 2.1.358: spawning `~/x.sh` fails with ENOENT.
      // https://code.claude.com/docs/en/hooks#exec-form-and-shell-form
      keepsTildeOfArgsHooks: "always",
      supportsMatcher: true,
    },
  ],
  [
    "claudecode-plugin",
    {
      class: ClaudecodePluginHooks,
      meta: {
        supportsProject: true,
        supportsGlobal: false,
        supportsImport: true,
      },
      ...converterCapabilities(ClaudecodePluginHooks.getConverterConfig()),
      keepsTildeOfArgsHooks: "always",
      supportsMatcher: true,
    },
  ],
  [
    "codebuddy",
    {
      class: CodebuddyHooks,
      meta: {
        // CodeBuddy Code hooks live under the top-level `hooks` key of
        // `.codebuddy/settings.json` (project) and `~/.codebuddy/settings.json`
        // (user), in the Claude-Code shape with command, http, prompt and
        // agent hooks.
        // `matcher` is a regex over the tool name (or the event's source);
        // UserPromptSubmit, Stop, SubagentStop and PostCompact fire
        // unconditionally.
        // https://www.codebuddy.ai/docs/cli/hooks
        // https://www.codebuddy.ai/docs/cli/plugins-reference
        supportsProject: true,
        supportsGlobal: true,
        supportsImport: true,
      },
      ...converterCapabilities(CodebuddyHooks.getConverterConfig()),
      supportsMatcher: true,
      matcherEvents: CODEBUDDY_MATCHER_HOOK_EVENTS,
    },
  ],
  [
    "codebuff",
    {
      class: CodebuffHooks,
      meta: {
        // Freebuff Desktop runs the user hooks file `~/.agents/hooks.json`
        // (Claude Code's format); there is no project-level hooks file, and the
        // Freebuff CLI does not run hooks.
        // https://github.com/CodebuffAI/freebuff/blob/9cd8afdd0c21c74e639250d0299247435e314eba/common/src/desktop-cloud/hooks.ts
        supportsProject: false,
        supportsGlobal: true,
        supportsImport: true,
      },
      ...converterCapabilities(CodebuffHooks.getConverterConfig()),
      supportsMatcher: true,
      // The adapter only emits PreToolUse / PostToolUse; other override-block
      // keys are dropped, so report them.
      dropsUnknownOverrideEvents: true,
    },
  ],
  [
    "codewhale",
    {
      class: CodewhaleHooks,
      meta: {
        // Codewhale hooks live in `.codewhale/hooks.toml` (project, top-level
        // `[[hooks]]`; honored once the workspace is trusted and the file bytes
        // approved with `/hooks approve`) and in the `[hooks]` table of
        // `~/.codewhale/config.toml` (global, shared with every other setting).
        // https://github.com/codewhale-hq/Codewhale/blob/v0.10.5/docs/HOOKS.md
        supportsProject: true,
        supportsGlobal: true,
        supportsImport: true,
      },
      supportedEvents: CODEWHALE_HOOK_EVENTS,
      supportedHookTypes: ["command"],
      // A matcher becomes a `tool_name` condition, which Codewhale accepts only
      // on events that carry a tool.
      supportsMatcher: true,
      matcherEvents: CODEWHALE_MATCHER_HOOK_EVENTS,
      // Override-block keys are emitted verbatim when they are Codewhale-only
      // event names (as an import files them). A native name of a mapped event
      // (such as `pre_compact` or `turn_end`) is read as its canonical event,
      // replacing the shared hooks of that event; the same rewrite is applied
      // here so the warnings below match. The adapter reports the rest.
      normalizeOverrideHooks: (overrideHooks) =>
        normalizeCodewhaleOverrideEventKeys({ overrideHooks }),
    },
  ],
  [
    "codexcli",
    {
      class: CodexcliHooks,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        supportsImport: true,
      },
      ...converterCapabilities(CODEXCLI_CONVERTER_CONFIG),
      supportsCommandWindows: true,
      supportsMatcher: true,
    },
  ],
  [
    "codexcli-plugin",
    {
      // `<plugin>/hooks/hooks.json`, the same format as `.codex/hooks.json`,
      // declared by the manifest's `extensions["com.openai"].hooks`.
      // https://developers.openai.com/plugins/build/plugins
      class: CodexcliPluginHooks,
      meta: { supportsProject: true, supportsGlobal: false, supportsImport: true },
      ...converterCapabilities(CODEXCLI_CONVERTER_CONFIG),
      supportsCommandWindows: true,
      supportsMatcher: true,
    },
  ],
  [
    "openbitfun",
    {
      class: OpenbitfunHooks,
      meta: {
        // Codex-shaped `hooks.json` at `.openbitfun/config/hooks.json`
        // (project; honored only when `app.hooks.project_hooks_enabled` is on)
        // and `<user root>/config/hooks.json` (global). Only command handlers run.
        // https://github.com/openBitFun/OpenBitFun/blob/main/docs/features/agent-hooks.md
        supportsProject: true,
        supportsGlobal: true,
        supportsImport: true,
      },
      ...converterCapabilities(OPENBITFUN_CONVERTER_CONFIG),
      supportsCommandWindows: true,
      supportsMatcher: true,
    },
  ],
  [
    "openhands",
    {
      class: OpenhandsHooks,
      meta: {
        // `.openhands/hooks.json` in the project root (no parent-folder
        // search) and the user-level `~/.openhands/hooks.json`, which the SDK
        // reads only when the project has no hooks file. Only command
        // handlers run.
        // https://docs.openhands.dev/openhands/usage/customization/hooks
        // https://github.com/OpenHands/software-agent-sdk/blob/v1.65.0/openhands-sdk/openhands/sdk/hooks/config.py
        supportsProject: true,
        supportsGlobal: true,
        supportsImport: true,
      },
      ...converterCapabilities(OPENHANDS_CONVERTER_CONFIG),
      supportsMatcher: true,
    },
  ],
  [
    "commandcode",
    {
      class: CommandcodeHooks,
      meta: {
        // Command Code hooks live under the top-level `hooks` key of
        // `.commandcode/settings.json` (project) and
        // `~/.commandcode/settings.json` (user), in the Claude-Code shape with
        // command hooks only. `matcher` is a regex over the tool name for
        // PreToolUse/PostToolUse; Stop and SessionStart fire unconditionally.
        // https://commandcode.ai/docs/hooks
        supportsProject: true,
        supportsGlobal: true,
        supportsImport: true,
      },
      ...converterCapabilities(COMMANDCODE_CONVERTER_CONFIG),
      supportsMatcher: true,
      matcherEvents: ["preToolUse", "postToolUse"],
    },
  ],
  [
    "copilot",
    {
      class: CopilotHooks,
      meta: {
        supportsProject: true,
        // User-scope hooks live in `~/.copilot/hooks/`, documented for both
        // VS Code and the coding agent.
        // https://code.visualstudio.com/docs/agent-customization/hooks
        supportsGlobal: true,
        supportsImport: true,
      },
      supportedEvents: COPILOT_HOOK_EVENTS,
      // `http` entries are documented for the cloud agent (VS Code runs only
      // `command` entries; the adapter warns about that).
      // https://docs.github.com/en/copilot/reference/hooks-reference
      supportedHookTypes: ["command", "http"],
      supportsMatcher: true,
      matcherEvents: COPILOT_MATCHER_HOOK_EVENTS,
    },
  ],
  [
    "copilotcli",
    {
      class: CopilotcliHooks,
      meta: {
        // Copilot CLI hooks support both project and global scope.
        // Project: <project>/.github/hooks/copilotcli-hooks.json
        // Global:  ~/.copilot/hooks/copilot-hooks.json
        // Reference: https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/use-hooks
        supportsProject: true,
        supportsGlobal: true,
        supportsImport: true,
      },
      supportedEvents: COPILOTCLI_HOOK_EVENTS,
      supportedHookTypes: ["command", "prompt", "http"],
      // `matcher` is honored on the six events the hooks reference documents
      // (preToolUse, postToolUse, permissionRequest, notification, preCompact,
      // subagentStart); the adapter emits it there and itself drops it (with a
      // warning) on the other events, keeping the hook. No `matcherEvents` here,
      // so the processor does not also report those hooks as skipped.
      // https://docs.github.com/en/copilot/reference/hooks-reference
      supportsPerHookArgs: true,
      supportsMatcher: true,
    },
  ],
  [
    "copilotcli-plugin",
    {
      // `<plugin>/com.github.copilot/hooks/hooks.json`, the same format as
      // `.github/hooks/*.json`.
      // https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-plugin-reference
      class: CopilotcliPluginHooks,
      meta: { supportsProject: true, supportsGlobal: false, supportsImport: true },
      supportedEvents: COPILOTCLI_HOOK_EVENTS,
      supportedHookTypes: ["command", "prompt", "http"],
      supportsPerHookArgs: true,
      supportsMatcher: true,
    },
  ],
  [
    "kilo",
    {
      class: KiloHooks,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        supportsImport: false,
      },
      supportedEvents: KILO_HOOK_EVENTS,
      supportedHookTypes: ["command"],
      supportsMatcher: true,
      matcherEvents: OPENCODE_MATCHER_HOOK_EVENTS,
      // The adapter only emits its own native events; unknown override-block
      // keys are dropped, so report them.
      dropsUnknownOverrideEvents: true,
    },
  ],
  [
    "mimocode",
    {
      class: MimocodeHooks,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        supportsImport: false,
      },
      supportedEvents: OPENCODE_HOOK_EVENTS,
      supportedHookTypes: ["command"],
      supportsMatcher: true,
      matcherEvents: OPENCODE_MATCHER_HOOK_EVENTS,
      // The adapter only emits its own native events; unknown override-block
      // keys are dropped, so report them.
      dropsUnknownOverrideEvents: true,
    },
  ],
  [
    "opencode",
    {
      class: OpencodeHooks,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        supportsImport: false,
      },
      // OpenCode 2.x: a `{ id, setup }` plugin (opencodev1 keeps the V1 lists).
      supportedEvents: OPENCODE_V2_HOOK_EVENTS,
      supportedHookTypes: ["command"],
      supportsMatcher: true,
      matcherEvents: OPENCODE_V2_MATCHER_HOOK_EVENTS,
      // The adapter only emits its own native events; unknown override-block
      // keys are dropped, so report them.
      dropsUnknownOverrideEvents: true,
    },
  ],
  [
    "opencodev1",
    {
      class: Opencodev1Hooks,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        supportsImport: false,
      },
      supportedEvents: OPENCODE_HOOK_EVENTS,
      supportedHookTypes: ["command"],
      supportsMatcher: true,
      matcherEvents: OPENCODE_MATCHER_HOOK_EVENTS,
      // The adapter only emits its own native events; unknown override-block
      // keys are dropped, so report them.
      dropsUnknownOverrideEvents: true,
    },
  ],
  [
    "pi",
    {
      class: PiHooks,
      meta: {
        // Pi discovers extensions from `.pi/extensions/` (project) and
        // `~/.pi/agent/extensions/` (global); rulesync generates a
        // rulesync-owned TypeScript extension in both scopes. Arbitrary
        // extension code cannot be parsed back into canonical hooks, so
        // import is unsupported (same as opencode/kilo).
        supportsProject: true,
        supportsGlobal: true,
        supportsImport: false,
      },
      supportedEvents: PI_HOOK_EVENTS,
      supportedHookTypes: ["command"],
      // Matchers are evaluated as regexes against `event.toolName` on Pi's
      // tool_call / tool_result events.
      supportsPerHookArgs: true,
      startsArgsHooksVerbatim: true,
      supportsMatcher: true,
      // The adapter only emits its own native events; unknown override-block
      // keys are dropped, so report them.
      dropsUnknownOverrideEvents: true,
    },
  ],
  [
    "omp",
    {
      class: OmpHooks,
      meta: {
        // oh-my-pi discovers extensions from `.omp/extensions/` (project) and
        // `~/.omp/agent/extensions/` (global); rulesync generates the same
        // kind of TypeScript extension as for Pi, so import is unsupported.
        supportsProject: true,
        supportsGlobal: true,
        supportsImport: false,
      },
      supportedEvents: OMP_HOOK_EVENTS,
      supportedHookTypes: ["command"],
      // Matchers are evaluated as regexes against `event.toolName` on
      // oh-my-pi's tool_call / tool_result events and on
      // tool_approval_requested (permissionRequest), against `event.agent` on
      // before_subagent_spawn, and against `permission_prompt` for
      // notification.
      supportsPerHookArgs: true,
      startsArgsHooksVerbatim: true,
      supportsMatcher: true,
      // The adapter only emits its own native events; unknown override-block
      // keys are dropped, so report them.
      dropsUnknownOverrideEvents: true,
    },
  ],
  [
    "gajaecode",
    {
      class: GajaecodeHooks,
      meta: {
        // Gajae-Code loads extensions from `~/.gjc/agent/extensions/` only; a
        // repository `.gjc/extensions/` or `.gjc/hooks/` module is never
        // loaded by an ordinary session, so hooks are global-only. rulesync
        // generates the same kind of TypeScript extension as for oh-my-pi, so
        // import is unsupported.
        supportsProject: false,
        supportsGlobal: true,
        supportsImport: false,
      },
      supportedEvents: GAJAECODE_HOOK_EVENTS,
      supportedHookTypes: ["command"],
      // Matchers are evaluated as regexes against `event.toolName` on
      // Gajae-Code's tool_call / tool_result events.
      supportsPerHookArgs: true,
      startsArgsHooksVerbatim: true,
      supportsMatcher: true,
      dropsUnknownOverrideEvents: true,
    },
  ],
  [
    "dsh",
    {
      class: DshHooks,
      meta: {
        // DeepSeek Harness has no hooks file: a native hook is a Cordis plugin
        // listening on typed events. rulesync generates one under
        // `~/.dsh/plugins/` and mounts it with a row in the home patch layer
        // `~/.dsh/cordis.patch.yml` (global only: a project has no patch layer).
        // Generated code cannot be parsed back, so import is unsupported.
        supportsProject: false,
        supportsGlobal: true,
        supportsImport: false,
      },
      supportedEvents: DSH_HOOK_EVENTS,
      supportedHookTypes: ["command"],
      // Tool matchers are tested against dsh's tool name and its canonical one,
      // a sessionStart matcher against the session source, and a subagent one
      // against the only agent type dsh can report.
      supportsMatcher: true,
      matcherEvents: DSH_MATCHER_HOOK_EVENTS,
      // The adapter only emits the events above; unknown override-block keys are
      // dropped, so report them.
      dropsUnknownOverrideEvents: true,
    },
  ],
  [
    "factorydroid",
    {
      class: FactorydroidHooks,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        supportsImport: true,
      },
      ...converterCapabilities(FACTORYDROID_CONVERTER_CONFIG),
      supportsMatcher: true,
    },
  ],
  [
    "freehand",
    {
      class: FreehandHooks,
      // Freehand reads hooks only from `hooks` in the user settings file
      // `~/.freehand/config.json` (or `$FREEHAND_HOME/config.json`); a
      // repository cannot add one. Its four events are `on_session_start`,
      // `pre_bash`, `post_bash` and `post_turn`, each a list of shell commands.
      // https://github.com/microsoft/FreeHand/blob/v0.1.6/src/freehand/hooks.py
      meta: { supportsProject: false, supportsGlobal: true, supportsImport: true },
      supportedEvents: FREEHAND_HOOK_EVENTS,
      supportedHookTypes: ["command"],
      // bash is Freehand's only tool: a tool matcher that selects the shell is
      // dropped, any other skips the hook (the adapter warns).
      supportsMatcher: true,
      matcherEvents: FREEHAND_MATCHER_HOOK_EVENTS,
      dropsUnknownOverrideEvents: true,
    },
  ],
  [
    "fx",
    {
      class: FxHooks,
      meta: {
        // fx hooks live under the top-level `hooks` key of `.fx/hooks.json`
        // (project, run only in a trusted folder) and `~/.fx/hooks.json`
        // (user), in the Claude-Code shape with command hooks only.
        // `matcher` filters on the tool name for the tool events and on the
        // source, reason or trigger for a few others; every other event fires
        // unconditionally.
        // https://github.com/vercel-labs/fx/blob/v0.0.20/src/core/hooks_host/loader.zig
        // https://github.com/vercel-labs/fx/blob/v0.0.20/src/hooks/event.zig
        supportsProject: true,
        supportsGlobal: true,
        supportsImport: true,
      },
      ...converterCapabilities(FxHooks.getConverterConfig()),
      startsArgsHooksVerbatim: true,
      supportsMatcher: true,
      matcherEvents: FX_MATCHER_HOOK_EVENTS,
    },
  ],
  [
    "cline",
    {
      class: ClineHooks,
      meta: {
        // File-based hooks live in `<project>/.clinerules/hooks/` and the global
        // `~/Documents/Cline/Hooks/`. Generated wrapper scripts cannot be read
        // back as canonical hook definitions, so import is unsupported.
        supportsProject: true,
        supportsGlobal: true,
        supportsImport: false,
      },
      supportedEvents: CLINE_HOOK_EVENTS,
      // A hook is an executable file; Cline has no prompt/http hook type.
      supportedHookTypes: ["command"],
      // The payload shape differs per event and the wrapper is a plain shell
      // script with no JSON parser to rely on, so a matcher cannot be enforced.
      supportsMatcher: false,
      // The adapter only emits its own native events; unknown override-block
      // keys are dropped, so report them.
      dropsUnknownOverrideEvents: true,
    },
  ],
  [
    "goose",
    {
      class: GooseHooks,
      meta: {
        // Goose auto-discovers plugins from both `.agents/plugins/` (project)
        // and `~/.agents/plugins/` (global). rulesync writes
        // `.agents/plugins/rulesync/hooks/hooks.json` in both modes.
        supportsProject: true,
        supportsGlobal: true,
        supportsImport: true,
      },
      ...converterCapabilities(GOOSE_CONVERTER_CONFIG),
      supportsMatcher: true,
    },
  ],
  [
    "hermesagent",
    {
      class: HermesagentHooks,
      meta: { supportsProject: false, supportsGlobal: true, supportsImport: true },
      // Hermes validates hooks against a fixed `VALID_HOOKS` event set and only
      // runs shell commands (shlex.split, shell=False) — `prompt`/`http` hooks
      // and unmapped canonical events have no native equivalent.
      // https://github.com/NousResearch/hermes-agent/blob/v1.1.1/apps/docs/content/en/user-guide/features/hooks.md
      supportedEvents: HERMESAGENT_HOOK_EVENTS,
      supportedHookTypes: ["command"],
      // `matcher` is only valid on pre_tool_call/on_tool_start/post_tool_call; the adapter
      // itself drops it (with a warning) on the other supported events.
      supportsMatcher: true,
      // Hermes-native event names are valid in the target override block and
      // are emitted verbatim after adapter validation.
    },
  ],
  [
    "jcode",
    {
      class: JcodeHooks,
      // jcode reads hooks only from the `[hooks]` table of the user config
      // `~/.jcode/config.toml`; there is no project-scoped hooks file.
      // https://github.com/1jehuang/jcode/blob/master/docs/HOOKS.md
      meta: { supportsProject: false, supportsGlobal: true, supportsImport: true },
      supportedEvents: JCODE_HOOK_EVENTS,
      // Hook commands are split shell-style and executed directly.
      supportedHookTypes: ["command"],
      // jcode hooks have no matcher. The adapter widens a matcher-scoped hook
      // to every tool (with a warning) instead of dropping it, so a `pre_tool`
      // guard is never lost; reporting it as skipped here would be wrong.
      supportsMatcher: true,
      dropsUnknownOverrideEvents: true,
      overrideOnlyEvents: JCODE_NATIVE_ONLY_HOOK_EVENTS,
    },
  ],
  [
    "kimchi",
    {
      class: KimchiHooks,
      // Kimchi reads the Claude-Code-shaped `hooks` of `.kimchi/hooks.json` in
      // a trusted folder, command hooks only. It has no user hooks file.
      // https://github.com/getkimchi/kimchi/blob/v1.70.1/src/extensions/kimchi-hooks/definition.ts
      meta: { supportsProject: true, supportsGlobal: false, supportsImport: true },
      ...converterCapabilities(KimchiHooks.getConverterConfig()),
      supportsCommandWindows: true,
      supportsMatcher: true,
      matcherEvents: KIMCHI_MATCHER_HOOK_EVENTS,
    },
  ],
  [
    "kimi-code",
    {
      class: KimiCodeHooks,
      meta: { supportsProject: false, supportsGlobal: true, supportsImport: true },
      supportedEvents: KIMI_CODE_HOOK_EVENTS,
      supportedHookTypes: ["command"],
      supportsMatcher: true,
    },
  ],
  [
    "kimi-code-plugin",
    {
      // Inline `hooks` list of the plugin manifest (`kimi.plugin.json`), the
      // same entries as the `[[hooks]]` rules of Kimi's `config.toml`.
      // https://moonshotai.github.io/kimi-code/en/customization/plugins.html#hooks-in-plugins
      class: KimiCodePluginHooks,
      meta: { supportsProject: true, supportsGlobal: false, supportsImport: true },
      supportedEvents: KIMI_CODE_HOOK_EVENTS,
      supportedHookTypes: ["command"],
      supportsMatcher: true,
    },
  ],
  [
    "deepagents",
    {
      class: DeepagentsHooks,
      // Hooks v2 loads `{project_root}/.deepagents/hooks.json` ahead of the
      // user-scoped `~/.deepagents/hooks.json`, so both scopes are writable.
      meta: { supportsProject: true, supportsGlobal: true, supportsImport: true },
      supportedEvents: DEEPAGENTS_HOOK_EVENTS,
      supportedHookTypes: ["command"],
      // v2 matcher groups carry the matcher; the pre-v2 flat list could not.
      supportsMatcher: true,
      // The adapter only emits its own native events; unknown override-block
      // keys are dropped, so report them.
      dropsUnknownOverrideEvents: true,
    },
  ],
  [
    "deepcode",
    {
      class: DeepcodeHooks,
      meta: {
        // DeepCode always runs the user hooks in `~/.deepcode/hooks.json`
        // (Claude-Code shape, command hooks only). Its project hooks
        // (`.deepcode/hooks.json`, `.claude/settings.json`) need approval and
        // the `claudecode` target already writes `.claude/settings.json`, so
        // rulesync treats DeepCode hooks as global-only.
        // https://github.com/HKUDS/DeepCode/blob/v2.4.0/core/harness/hooks/discovery.py
        supportsProject: false,
        supportsGlobal: true,
        supportsImport: true,
      },
      ...converterCapabilities(DeepcodeHooks.getConverterConfig()),
      supportsMatcher: true,
      matcherEvents: [
        "preToolUse",
        "postToolUse",
        "permissionRequest",
        "sessionStart",
        "sessionEnd",
        "preCompact",
        "postCompact",
        "subagentStart",
      ],
    },
  ],
  [
    "kiro",
    {
      class: KiroHooks,
      meta: {
        // Kiro hooks are project-level only (consistent with existing Kiro features).
        // Hooks are written to .kiro/agents/default.json alongside subagent configs.
        supportsProject: true,
        supportsGlobal: false,
        supportsImport: true,
      },
      supportedEvents: KIRO_HOOK_EVENTS,
      supportedHookTypes: ["command"],
      supportsMatcher: true,
      // The shared `kiro` override block carries this format's own native keys
      // (`fileEdited`, `fileCreated`, …) plus the standalone-format triggers the
      // other Kiro targets read. The adapter filters that block against its own
      // vocabulary and reports what it drops.
    },
  ],
  [
    // Kiro CLI 3.0 reads the same standalone `.kiro/hooks/*.json` v1 format the
    // IDE reads — its migration guide states the embedded agent-config format
    // the legacy `kiro` alias writes "does not work in 3.0" — so this entry
    // mirrors the `kiro-ide` one below, including the user-scope
    // `~/.kiro/hooks/` location and the shared `kiro` override key (both write
    // the same file, so a per-target key would be last-writer-wins).
    // Reference: https://kiro.dev/docs/cli/v3/hooks-migration/
    "kiro-cli",
    {
      class: KiroCliHooks,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        supportsImport: true,
      },
      supportedEvents: KIRO_IDE_HOOK_EVENTS,
      supportedHookTypes: ["command", "prompt"],
      supportsMatcher: true,
      supportsPerHookEnabled: true,
      supportsPerHookConfirm: true,
      supportsPerHookSessionTypes: true,
      // Triggers with no canonical event (PostFileSave, PreTaskExec, …)
      // supplied via the shared `kiro` override block are emitted verbatim.
    },
  ],
  [
    // Kiro IDE 1.0 reads structured JSON hooks from `.kiro/hooks/` (workspace)
    // and `~/.kiro/hooks/` (user). A single file may declare multiple hooks in
    // its `hooks` array, so rulesync emits all hooks into one `rulesync.json`
    // file ({ "version": "v1", "hooks": [ ... ] }). The IDE supports both
    // `agent` (prompt) and `command` actions.
    // Reference: https://kiro.dev/docs/hooks/
    "kiro-ide",
    {
      class: KiroIdeHooks,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        supportsImport: true,
      },
      supportedEvents: KIRO_IDE_HOOK_EVENTS,
      supportedHookTypes: ["command", "prompt"],
      supportsMatcher: true,
      supportsPerHookEnabled: true,
      supportsPerHookConfirm: true,
      supportsPerHookSessionTypes: true,
      // IDE-only triggers (PostFileSave, PreTaskExec, …) supplied via the
      // shared `kiro` override block are emitted verbatim.
    },
  ],
  [
    "lettacode",
    {
      class: LettacodeHooks,
      meta: {
        // Letta Code hooks live under the top-level `hooks` key of
        // `.letta/settings.json` (project) and `~/.letta/settings.json`
        // (user), in the Claude-Code shape. Only command hooks are emitted,
        // with timeouts in milliseconds. `matcher` applies to the tool events.
        // https://github.com/letta-ai/letta-code/blob/main/src/hooks/types.ts
        supportsProject: true,
        supportsGlobal: true,
        supportsImport: true,
      },
      ...converterCapabilities(LETTACODE_CONVERTER_CONFIG),
      supportsMatcher: true,
      matcherEvents: ["preToolUse", "postToolUse", "postToolUseFailure", "permissionRequest"],
    },
  ],
  [
    "devin",
    {
      class: DevinHooks,
      meta: {
        // Devin Local hooks live in the standalone `.devin/hooks.v1.json`
        // (project) and under the `hooks` key of `~/.config/devin/config.json`
        // (global). Each event maps to Claude-style
        // `{ matcher?, hooks: [{ type, command|prompt, timeout? }] }` groups.
        supportsProject: true,
        supportsGlobal: true,
        supportsImport: true,
      },
      ...converterCapabilities(DEVIN_CONVERTER_CONFIG),
      supportsMatcher: true,
    },
  ],
  [
    "devin-plugin",
    {
      // `<plugin>/hooks.json`, the same bare event map as `.devin/hooks.v1.json`.
      // https://docs.devin.ai/cli/extensibility/plugins/overview
      class: DevinPluginHooks,
      meta: { supportsProject: true, supportsGlobal: false, supportsImport: true },
      ...converterCapabilities(DEVIN_CONVERTER_CONFIG),
      supportsMatcher: true,
    },
  ],
  [
    "augmentcode",
    {
      class: AugmentcodeHooks,
      meta: {
        // Auggie CLI hooks live under the `hooks` key of the shared settings file
        // `.augment/settings.json` (project) / `~/.augment/settings.json` (global),
        // mirroring Claude Code's per-event matcher arrays.
        supportsProject: true,
        supportsGlobal: true,
        supportsImport: true,
      },
      ...converterCapabilities(AUGMENTCODE_CONVERTER_CONFIG),
      // Auggie 1.3.1 expands only `${VAR}` before it spawns `command`, and runs
      // a hook with an empty list through the shell.
      // https://docs.augmentcode.com/cli/hooks#running-a-program-with-args
      keepsTildeOfArgsHooks: "non-empty",
      supportsMatcher: true,
    },
  ],
  [
    "augmentcode-plugin",
    {
      class: AugmentcodePluginHooks,
      meta: {
        // Auggie plugin bundles ship hooks in `<plugin>/hooks/hooks.json`.
        // https://docs.augmentcode.com/cli/plugins
        supportsProject: true,
        supportsGlobal: false,
        supportsImport: true,
      },
      ...converterCapabilities(AUGMENTCODE_PLUGIN_CONVERTER_CONFIG),
      supportsMatcher: true,
    },
  ],
  [
    "bob",
    {
      class: BobHooks,
      meta: {
        // IBM Bob hooks live under the top-level `hooks` key of the shared
        // settings file `.bob/settings.json` (project) /
        // `~/.bob/settings/settings.json` (global). Command hooks and http
        // hooks are supported, and a matcher applies to every event but
        // UserPromptSubmit and Stop. The Bob Shell 2.1.0 events are written
        // only from the `bob.hooks` override (see BOB_OPT_IN_HOOK_EVENTS).
        // https://bob.ibm.com/docs/ide/configuration/lifecycle-hooks
        supportsProject: true,
        supportsGlobal: true,
        supportsImport: true,
      },
      ...converterCapabilities(BobHooks.getConverterConfig()),
      supportsMatcher: true,
      matcherEvents: BOB_MATCHER_HOOK_EVENTS,
      dropsUnknownOverrideEvents: true,
      overrideOnlyEvents: BOB_NATIVE_HOOK_EVENTS,
      overrideOptIn: {
        events: BOB_OPT_IN_HOOK_EVENTS,
        note: "They need Bob Shell 2.1.0 or later, and an older Bob Shell ignores the whole hooks block of a settings file that names them.",
      },
    },
  ],
  [
    "continue",
    {
      class: ContinueHooks,
      meta: {
        // Continue CLI hooks live under the top-level `hooks` key of
        // `.continue/settings.json` (project) and `~/.continue/settings.json`
        // (global), in the Claude-Code shape with command, http, prompt and
        // agent handlers. `matcher` is a regex over the event's subject;
        // UserPromptSubmit, Stop, TeammateIdle, TaskCompleted, WorktreeCreate
        // and WorktreeRemove fire unconditionally.
        // https://github.com/continuedev/continue/blob/5522c6f44ca0ac3528b37244818fbfa39b5af470/extensions/cli/src/hooks/types.ts
        supportsProject: true,
        supportsGlobal: true,
        supportsImport: true,
      },
      ...converterCapabilities(ContinueHooks.getConverterConfig()),
      supportsMatcher: true,
      matcherEvents: [
        "preToolUse",
        "postToolUse",
        "postToolUseFailure",
        "permissionRequest",
        "sessionStart",
        "sessionEnd",
        "notification",
        "subagentStart",
        "subagentStop",
        "preCompact",
        "configChange",
      ],
    },
  ],
  [
    "cortexcode",
    {
      class: CortexcodeHooks,
      meta: {
        // Snowflake Cortex Code hooks live under the top-level `hooks` key of
        // `.cortex/settings.json` (project) and of the dedicated
        // `~/.snowflake/cortex/hooks.json` (global), in the Claude-Code shape
        // with command and prompt hooks. `matcher` is a regex over the tool
        // name; UserPromptSubmit and Stop fire unconditionally.
        // https://docs.snowflake.com/en/user-guide/cortex-code/extensibility
        supportsProject: true,
        supportsGlobal: true,
        supportsImport: true,
      },
      ...converterCapabilities(CortexcodeHooks.getConverterConfig()),
      supportsMatcher: true,
      matcherEvents: [
        "preToolUse",
        "postToolUse",
        "permissionRequest",
        "sessionStart",
        "sessionEnd",
        "preCompact",
        "subagentStop",
        "notification",
        "setup",
      ],
    },
  ],
  [
    "junie",
    {
      class: JunieHooks,
      meta: {
        // Junie CLI only runs user-scope hooks (~/.junie/config.json); project
        // hooks in .junie/config.json are ignored by default for safety, so
        // rulesync treats Junie hooks as global-only.
        supportsProject: false,
        supportsGlobal: true,
        supportsImport: true,
      },
      ...converterCapabilities(JUNIE_CONVERTER_CONFIG),
      supportsMatcher: true,
    },
  ],
  [
    "gitlabduo",
    {
      class: GitlabduoHooks,
      meta: {
        // GitLab Duo CLI reads `~/.gitlab/duo/hooks.json` (user) and
        // `<project>/.gitlab/duo/hooks.json` (project; opt-in via
        // `--enable-project-hooks` / `GITLAB_ENABLE_PROJECT_HOOKS=true`).
        // https://docs.gitlab.com/user/gitlab_duo_cli/customize/
        supportsProject: true,
        supportsGlobal: true,
        supportsImport: true,
      },
      ...converterCapabilities(GITLABDUO_CONVERTER_CONFIG),
      supportsMatcher: true,
    },
  ],
  [
    "tabnine",
    {
      class: TabnineHooks,
      meta: {
        // Tabnine CLI hooks live under the top-level `hooks` key of the shared
        // settings file `.tabnine/agent/settings.json` (project) /
        // `~/.tabnine/agent/settings.json` (user). Only command hooks exist;
        // `matcher` is a regex on the two tool events and an exact string on
        // the lifecycle events, so every event accepts one.
        // https://docs.tabnine.com/main/getting-started/tabnine-cli/features/hooks
        supportsProject: true,
        supportsGlobal: true,
        supportsImport: true,
      },
      supportedEvents: TABNINE_HOOK_EVENTS,
      supportedHookTypes: ["command"],
      supportsMatcher: true,
    },
  ],
  [
    "trae",
    {
      class: TraeHooks,
      meta: {
        // TRAE hooks live in the dedicated `.trae/hooks.json` (project) and
        // `~/.trae/hooks.json` (global), with command hooks only. `matcher` is
        // a regex over the tool name (PreToolUse/PostToolUse) or the
        // notification type (Notification); other events take none.
        // https://docs.trae.ai/ide/hook-configuration-reference?_lang=en
        supportsProject: true,
        supportsGlobal: true,
        supportsImport: true,
      },
      ...converterCapabilities(TraeHooks.getConverterConfig()),
      supportsMatcher: true,
      matcherEvents: ["preToolUse", "postToolUse", "notification"],
    },
  ],
  [
    "vibe",
    {
      class: VibeHooks,
      meta: {
        // Mistral Vibe hooks live in `.vibe/hooks.toml` (project) /
        // `~/.vibe/hooks.toml` (global). Since v2.21.0 they load unconditionally
        // when declared — the experimental gate flag is gone.
        supportsProject: true,
        supportsGlobal: true,
        supportsImport: true,
      },
      supportedEvents: VIBE_HOOK_EVENTS,
      supportedHookTypes: ["command"],
      // Every Vibe event accepts a `match` (fnmatch glob or `re:` regex): a
      // tool name on pre_tool/post_tool, an agent name on post_agent,
      // pre_agent, pre_llm and post_llm (the adapter writes `main` for `stop`
      // and, by default, `beforeSubmitPrompt`), and the source / reason /
      // notification type on session_start / session_end / notification.
      supportsMatcher: true,
      // The adapter only emits its own native events; unknown override-block
      // keys are dropped, so report them.
      dropsUnknownOverrideEvents: true,
    },
  ],
  [
    "vibe-plugin",
    {
      // `<plugin>/ai.mistral.vibe/hooks.toml`, the same `[[hooks]]` array as
      // `.vibe/hooks.toml`.
      // https://github.com/mistralai/mistral-vibe/blob/v2.25.8/vibe/core/plugins/_native.py
      class: VibePluginHooks,
      meta: { supportsProject: true, supportsGlobal: false, supportsImport: true },
      supportedEvents: VIBE_HOOK_EVENTS,
      supportedHookTypes: ["command"],
      supportsMatcher: true,
      dropsUnknownOverrideEvents: true,
    },
  ],
  [
    "pool",
    {
      // Pool hooks live under the `hooks` key of its settings file,
      // `.poolside/settings.yaml` (project) / `~/.config/poolside/settings.yaml`
      // (global), as a flat `<Event>: [{name, matcher, command, timeout}]`
      // list per event. `matcher` is tested against the tool name on
      // PreToolUse/PostToolUse only (`*` any, bare name exact, `a|b` list,
      // else regex) and is written as `*` on the other events, which Pool
      // ignores it on. https://docs.poolside.ai/hooks
      class: PoolHooks,
      meta: { supportsProject: true, supportsGlobal: true, supportsImport: true },
      supportedEvents: POOL_HOOK_EVENTS,
      supportedHookTypes: ["command"],
      supportsMatcher: true,
      // Event names under the `pool.hooks` override (e.g. ones an import
      // filed there) are emitted verbatim by the adapter.
    },
  ],
  ["qoder", qoderHooksFactory(QoderHooks)],
  // Qoder CN shares Qoder's project `.qoder/settings.json` and hook shape; the
  // user file is `~/.qoder-cn/settings.json`.
  // https://docs.qoder.cn/user-guide/hooks
  ["qodercn", qoderHooksFactory(QodercnHooks)],
  [
    "qwencode",
    {
      // Qwen Code hooks live under the `hooks` key of `.qwen/settings.json`
      // (project) / `~/.qwen/settings.json` (global), using Claude-style
      // PascalCase per-matcher arrays. Qwen's event set differs from Gemini CLI.
      class: QwencodeHooks,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        supportsImport: true,
      },
      supportedEvents: QWENCODE_HOOK_EVENTS,
      // Qwen Code documents four hook executor types, and the adapter emits
      // all of them faithfully (including per-type fields like `url`).
      supportedHookTypes: ["command", "prompt", "http", "function"],
      supportsPerHookArgs: true,
      // Only the project directory placeholders are replaced in `command`.
      // https://github.com/QwenLM/qwen-code/blob/4d23c38/packages/core/src/hooks/hookRunner.ts
      keepsTildeOfArgsHooks: "always",
      supportsMatcher: true,
      // Qwen Code v0.29.9+ reads the per-hook `if` permission rule on
      // command, http and prompt hooks; the adapter skips a `function` hook
      // carrying one.
      supportsPerHookIf: true,
      // Qwen Code v0.30.0+ keeps a hook with `"enabled": false` configured
      // but does not run it.
      supportsPerHookEnabled: true,
    },
  ],
  [
    "reasonix",
    {
      // Reasonix hooks live in a Claude-Code-style but standalone JSON file:
      // `.reasonix/settings.json` (project) / `~/.reasonix/settings.json`
      // (global) — separate from the `[permissions]`/`[[plugins]]` TOML config
      // the MCP/permissions adapters share. Only the four documented events
      // (PreToolUse/PostToolUse/UserPromptSubmit/Stop) are mapped; the
      // .mcp.json/rules/skills scope is deferred per the upstream issue.
      class: ReasonixHooks,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        supportsImport: true,
      },
      supportedEvents: REASONIX_HOOK_EVENTS,
      supportedHookTypes: ["command"],
      // Only PreToolUse/PostToolUse honor `match`; the adapter itself drops it
      // (with a warning) on UserPromptSubmit/Stop.
      supportsMatcher: true,
      // The adapter only emits its own native events; unknown override-block
      // keys are dropped, so report them.
      dropsUnknownOverrideEvents: true,
    },
  ],
  [
    "grokbuild",
    {
      // Grok Build (xAI) hooks live in a standalone, Claude-Code-
      // compatible JSON file: `.grok/hooks/rulesync.json` (project) /
      // `~/.grok/hooks/rulesync.json` (global). All 14 documented events map 1:1
      // onto existing canonical arms; a `matcher` is honored on the tool-name
      // events (PreToolUse/PostToolUse/PostToolUseFailure/PermissionDenied).
      // Handlers are `command`, `http` and (Grok Build 2.0.25+) `prompt`, the
      // last on six events only.
      // Reference: https://docs.x.ai/build/features/hooks
      class: GrokbuildHooks,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        supportsImport: true,
      },
      ...converterCapabilities(GROKBUILD_CONVERTER_CONFIG),
      // Tool-name events honor `matcher`; the adapter drops it (with a warning)
      // on the matcher-less lifecycle events.
      // Seen with Grok 1.0.116: "command not found: ~/x.sh". Not documented.
      keepsTildeOfArgsHooks: "always",
      supportsMatcher: true,
    },
  ],
  [
    "crush",
    {
      // Crush hooks live under the `hooks` key of `<project>/crush.json` (or
      // `.crush.json`) and `~/.config/crush/crush.json`, as a flat
      // `<Event>: [{name, matcher, command, timeout}]` list. `matcher` is a
      // regex on the tool name, accepted only on tool events.
      // https://github.com/charmbracelet/crush/blob/v0.99.0/docs/hooks/README.md
      class: CrushHooks,
      meta: { supportsProject: true, supportsGlobal: true, supportsImport: true },
      supportedEvents: CRUSH_HOOK_EVENTS,
      supportedHookTypes: ["command"],
      supportsMatcher: true,
      // A `crush.hooks` override key that names a Crush event (e.g. one an
      // import filed there) is emitted verbatim by the adapter; any other key
      // is skipped with a warning, since Crush rejects unknown events.
    },
  ],
  [
    "zcode",
    {
      // ZCode hooks live under the `hooks` key of its config file —
      // `<project>/.zcode/config.json` (workspace) or `~/.zcode/cli/config.json`
      // (user) — with the event map nested under `hooks.events`. Workspace
      // hooks run once the user trusts them in ZCode.
      class: ZcodeHooks,
      meta: { supportsProject: true, supportsGlobal: true, supportsImport: true },
      ...converterCapabilities(ZCODE_CONVERTER_CONFIG),
      supportsMatcher: true,
    },
  ],
  [
    "zcode-plugin",
    {
      // `<plugin>/hooks/hooks.json`, the event map directly under `hooks`.
      // https://zcode.z.ai/en/docs/plugin
      class: ZcodePluginHooks,
      meta: { supportsProject: true, supportsGlobal: false, supportsImport: true },
      ...converterCapabilities(ZCODE_PLUGIN_CONVERTER_CONFIG),
      supportsMatcher: true,
    },
  ],
  [
    "zero",
    {
      // Zero reads a flat `{ enabled, hooks: [{ id, event, matcher, command,
      // args, enabled }] }` list from `.zero/hooks.json` and
      // `<user config dir>/zero/hooks.json`. A matcher is an exact tool or
      // specialist name or a `*` glob, valid on tool and specialist events.
      // https://github.com/Twigpine/zero/blob/main/docs/EXTENDING.md
      class: ZeroHooks,
      meta: { supportsProject: true, supportsGlobal: true, supportsImport: true },
      supportedEvents: ZERO_HOOK_EVENTS,
      supportedHookTypes: ["command"],
      supportsPerHookArgs: true,
      startsArgsHooksVerbatim: true,
      supportsMatcher: true,
      matcherEvents: ZERO_MATCHER_EVENTS,
      dropsUnknownOverrideEvents: true,
      supportsPerHookEnabled: true,
    },
  ],
]);

// The targets whose hooks format carries a per-hook field, named in the
// dropped-field warnings so the list cannot drift from the factories.
function targetsSupporting(
  capability:
    | "supportsPerHookEnabled"
    | "supportsPerHookConfirm"
    | "supportsPerHookSessionTypes"
    | "supportsPerHookIf"
    | "supportsPerHookWhen"
    | "supportsPerHookArgs"
    | "supportsCommandRegex",
): string {
  return [...toolHooksFactories.entries()]
    .filter(([, f]) => f[capability])
    .map(([t]) => t)
    .join(" / ");
}

// Project-mode generation/import should only expose tools that actually write
// hooks into the workspace. This keeps global-only targets out of project
// target lists while still allowing them in global mode.
const hooksProcessorToolTargets: ToolTarget[] = [...toolHooksFactories.entries()]
  .filter(([, f]) => f.meta.supportsProject)
  .map(([t]) => t);
const hooksProcessorToolTargetsGlobal: ToolTarget[] = [...toolHooksFactories.entries()]
  .filter(([, f]) => f.meta.supportsGlobal)
  .map(([t]) => t);
const hooksProcessorToolTargetsImportable: ToolTarget[] = [...toolHooksFactories.entries()]
  .filter(([, f]) => f.meta.supportsProject && f.meta.supportsImport)
  .map(([t]) => t);
const hooksProcessorToolTargetsGlobalImportable: ToolTarget[] = [...toolHooksFactories.entries()]
  .filter(([, f]) => f.meta.supportsGlobal && f.meta.supportsImport)
  .map(([t]) => t);

export class HooksProcessor extends FeatureProcessor {
  private readonly toolTarget: HooksProcessorToolTarget;
  private readonly global: boolean;

  protected override isGlobalScope(): boolean {
    return this.global;
  }

  protected override sweepsThroughInRootLinks(): boolean {
    return this.global;
  }
  private readonly preserveUnownedHooks: boolean | undefined;
  private readonly refuseNonBooleanFailClosed: boolean;
  private readonly forConversion: boolean;
  /** Whether this run generated hooks, so the sweep has nothing of its own to report. */
  private hasGenerated = false;

  /**
   * `refuseNonBooleanFailClosed` is for `rulesync import` and `rulesync
   * convert`: a converted hook whose `failClosed` is not a boolean stops them
   * with an error naming the tool file. `convert` hands the hooks straight to
   * another tool's generator, without the schema check, and a generator drops
   * such a `failClosed`, leaving the hook to the destination's default on a
   * failure; `import` would be stopped by that check, but with an error that
   * names neither the file nor the fix. `fetch` leaves it off: it writes what it
   * read, for `generate` to refuse. `forConversion` is for `rulesync convert`
   * alone (see `ToolHooks.toRulesyncHooks`).
   */
  constructor({
    outputRoot = process.cwd(),
    inputRoots,
    toolTarget,
    global = false,
    dryRun = false,
    preserveUnownedHooks,
    refuseNonBooleanFailClosed = false,
    forConversion = false,
    logger,
  }: {
    outputRoot?: string;
    inputRoots?: readonly [string, ...string[]] | readonly string[];
    toolTarget: ToolTarget;
    global?: boolean;
    dryRun?: boolean;
    preserveUnownedHooks?: boolean;
    refuseNonBooleanFailClosed?: boolean;
    forConversion?: boolean;
    logger: Logger;
  }) {
    super({ outputRoot, inputRoots, dryRun, logger });
    const result = v.safeParse(HooksProcessorToolTargetSchema, toolTarget);
    if (!result.success) {
      throw new Error(
        `Invalid tool target for HooksProcessor: ${toolTarget}. ${formatError(result.error)}`,
      );
    }
    this.toolTarget = result.data;
    this.global = global;
    this.preserveUnownedHooks = preserveUnownedHooks;
    this.refuseNonBooleanFailClosed = refuseNonBooleanFailClosed;
    this.forConversion = forConversion;
  }

  async loadRulesyncFiles(): Promise<RulesyncFile[]> {
    // `inputRoots[i]` is a source tree itself (e.g. `/repo/.rulesync.local`);
    // hooks files live directly inside it (no implicit `.rulesync/` prefix).
    //
    // Multi-root policy: the last root that provides a hooks file wins the
    // whole file (see the inputRoots plan). Recommended and legacy paths are
    // treated equally per-root — either one qualifies as "root has hooks".
    const paths = RulesyncHooks.getSettablePaths();
    const relativePaths = getRulesyncSourceCandidates({ paths }).map(
      (candidate) => candidate.relativeFilePath,
    );
    try {
      const winningRoot = await pickLastRootWithFile({
        inputRoots: this.inputRoots,
        relativePaths,
        logger: this.logger,
        artifactName: "The hooks file",
      });
      const sourceTree = winningRoot ?? this.inputRoots[0];

      return [
        await RulesyncHooks.fromFile({
          outputRoot: dirname(sourceTree),
          relativeDirPath: basename(sourceTree),
          validate: true,
        }),
      ];
    } catch (error) {
      this.reportRulesyncSourceLoadError({
        message: `Failed to load Rulesync hooks file (${RULESYNC_HOOKS_RELATIVE_FILE_PATH})`,
        error,
      });
      return [];
    }
  }

  async loadToolFiles({
    forDeletion = false,
  }: {
    forDeletion?: boolean;
  } = {}): Promise<ToolFile[]> {
    try {
      const factory = toolHooksFactories.get(this.toolTarget);
      if (!factory) throw new Error(`Unsupported tool target: ${this.toolTarget}`);
      const paths = factory.class.getSettablePaths({ global: this.global });

      if (forDeletion) {
        const toolHooks = factory.class.forDeletion({
          outputRoot: this.outputRoot,
          relativeDirPath: paths.relativeDirPath,
          relativeFilePath: paths.relativeFilePath,
          global: this.global,
        });
        const auxiliaryFiles = await factory.class.getDeletableAuxiliaryFiles({
          outputRoot: this.outputRoot,
          global: this.global,
          ...(!this.hasGenerated && { logger: this.logger }),
        });
        const list = [
          ...(toolHooks.isDeletable() ? [toolHooks] : []),
          ...auxiliaryFiles.filter((file) => file.isDeletable()),
        ];
        this.logger.debug(
          `Successfully loaded ${list.length} ${this.toolTarget} hooks files for deletion`,
        );
        return list;
      }

      const toolHooks = await factory.class.fromFile({
        outputRoot: this.outputRoot,
        validate: true,
        global: this.global,
        logger: this.logger,
      });
      this.logger.debug(`Successfully loaded 1 ${this.toolTarget} hooks file`);
      return [toolHooks];
    } catch (error) {
      const message = `Failed to load hooks files for tool target: ${this.toolTarget}`;
      const reason = formatError(error);
      // The tool's own config simply not being there yet is the normal first
      // run, so it stays at debug. Matching on `code` rather than on the
      // message keeps a wrapped or localized error from being read as absence.
      if (isFileNotFoundError(error)) {
        this.logger.debug(`${message}: ${reason}`);
      } else {
        reportToolLoadError({ logger: this.logger, message, reason });
        // What it would have removed stays, so the run must not pass for done.
        if (forDeletion) this.recordFailedRemoval();
      }
      return [];
    }
  }

  async convertRulesyncFilesToToolFiles(rulesyncFiles: RulesyncFile[]): Promise<ToolFile[]> {
    const rulesyncHooks = rulesyncFiles.find((f): f is RulesyncHooks => f instanceof RulesyncHooks);
    if (!rulesyncHooks) {
      throw new Error(`No ${RULESYNC_HOOKS_RELATIVE_FILE_PATH} found.`);
    }
    this.hasGenerated = true;

    const factory = toolHooksFactories.get(this.toolTarget);
    if (!factory) throw new Error(`Unsupported tool target: ${this.toolTarget}`);

    const config = rulesyncHooks.getJson();
    const sharedHooks = config.hooks;
    const overrideKey = HOOKS_OVERRIDE_KEY_ALIASES[this.toolTarget] ?? this.toolTarget;
    warnIgnoredAliasSourceBlock({ config, toolTarget: this.toolTarget, logger: this.logger });
    const overrideHooks = overrideHooksOf({ config, overrideKey, factory });
    const effectiveHooks = { ...sharedHooks, ...overrideHooks };
    const skippedEvents = unsupportedEventNames({ factory, sharedHooks, effectiveHooks });
    const emittedHooks = emittedHooksOf({ factory, sharedHooks, overrideHooks });

    // Warn about unsupported events
    {
      const optInEvents = factory.overrideOptIn?.events ?? {};
      const isOptIn = (e: string): e is HookEvent => Object.hasOwn(optInEvents, e);
      const overrideKeys = new Set(Object.keys(overrideHooks));
      const skipped = skippedEvents.filter((e) => !isOptIn(e));
      // A shared-block opt-in event, unless the override already authors it
      // under its native name.
      const optIn = skippedEvents
        .filter(isOptIn)
        .filter((e) => Object.hasOwn(sharedHooks, e) && !overrideKeys.has(optInEvents[e] ?? ""));
      // An opt-in event authored in the override under its canonical name.
      const misnamed = skippedEvents.filter(isOptIn).filter((e) => overrideKeys.has(e));
      if (skipped.length > 0) {
        const eventNotes = factory.unsupportedEventNotes ?? {};
        const notes = [
          ...new Set(
            skipped.flatMap((e) => {
              const note = Object.hasOwn(eventNotes, e)
                ? eventNotes[e as keyof typeof eventNotes]
                : undefined;
              return note === undefined ? [] : [note];
            }),
          ),
        ];
        this.logger.warn(
          `Skipped hook event(s) for ${this.toolTarget} (not supported): ${skipped.join(", ")}${notes.length > 0 ? `. ${notes.join(" ")}` : ""}`,
        );
      }
      if (optIn.length > 0) {
        const nativeNames = optIn.map((e) => optInEvents[e]).join(", ");
        this.logger.warn(
          `Skipped hook event(s) for ${this.toolTarget}: ${optIn.join(", ")}. ${factory.overrideOptIn?.note} To opt in, author them under the "${overrideKey}.hooks" override with the native name(s) ${nativeNames}.`,
        );
      }
      if (misnamed.length > 0) {
        const nativeNames = misnamed.map((e) => optInEvents[e]).join(", ");
        this.logger.warn(
          `Skipped "${overrideKey}.hooks" key(s) for ${this.toolTarget}: ${misnamed.join(", ")}. Use the native name(s) ${nativeNames} instead.`,
        );
      }
    }

    // Warn about unsupported hook types
    {
      const supportedHookTypes: Set<string> = new Set(factory.supportedHookTypes);
      const unsupportedTypeToEvents = new Map<string, Set<string>>();
      for (const [event, defs] of Object.entries(emittedHooks.effective)) {
        for (const def of defs as unknown[]) {
          const hookDef = def as { type?: string };
          const hookType = hookDef.type ?? "command";
          if (!supportedHookTypes.has(hookType)) {
            const events = unsupportedTypeToEvents.get(hookType) ?? new Set<string>();
            events.add(event);
            unsupportedTypeToEvents.set(hookType, events);
          }
        }
      }

      for (const [hookType, events] of unsupportedTypeToEvents) {
        this.logger.warn(
          `Skipped ${hookType}-type hook(s) for ${this.toolTarget} (not supported): ${Array.from(events).join(", ")}`,
        );
      }
    }

    this.warnAboutDroppedPerHookFields({
      factory,
      canonicalHooks: emittedHooks.canonical,
      effectiveHooks: emittedHooks.effective,
    });

    // Warn about unsupported matcher
    const eventsWithUnsupportedMatcher = unsupportedMatcherEventNames({
      factory,
      effectiveHooks: emittedHooks.effective,
    });
    if (eventsWithUnsupportedMatcher.length > 0) {
      this.logger.warn(
        `Skipped matcher hook(s) for ${this.toolTarget} (not supported): ${eventsWithUnsupportedMatcher.join(", ")}`,
      );
    }

    const toolHooks = await factory.class.fromRulesyncHooks({
      outputRoot: this.outputRoot,
      rulesyncHooks: this.withoutUnsupportedConditionHooks({
        factory,
        rulesyncHooks,
        overrideKey,
        emittedSharedEvents: new Set(Object.keys(emittedHooks.canonical)),
      }),
      validate: true,
      global: this.global,
      preserveUnowned: this.resolvePreserveUnowned(factory),
      // The converter is shared by every target, so its warnings say what is
      // wrong but not which file is being written. Every other warning here
      // names the tool, and one generate run walks all of them.
      logger: withToolTargetPrefix({ logger: this.logger, toolTarget: this.toolTarget }),
    });

    const result: ToolFile[] = [toolHooks];
    const auxiliaryFiles = await factory.class.getAuxiliaryFiles({
      outputRoot: this.outputRoot,
      global: this.global,
      toolHooks,
      logger: withToolTargetPrefix({ logger: this.logger, toolTarget: this.toolTarget }),
    });
    result.push(...auxiliaryFiles);

    return result;
  }

  /**
   * Drops the definitions carrying a condition this target cannot express:
   * the per-hook `if` (unless `supportsPerHookIf`) and the matcher-entry
   * `when` (unless `supportsPerHookWhen`). The `args` of the remaining hooks
   * are written into `command` for a target without them
   * (`supportsPerHookArgs`).
   */
  private withoutUnsupportedConditionHooks(params: {
    factory: ToolHooksFactory;
    rulesyncHooks: RulesyncHooks;
    overrideKey: string;
    /** The shared events this target writes and its override block leaves alone. */
    emittedSharedEvents: ReadonlySet<string>;
  }): RulesyncHooks {
    const { factory, overrideKey, emittedSharedEvents } = params;
    let { rulesyncHooks } = params;
    if (!factory.supportsPerHookIf) {
      rulesyncHooks = this.withoutConditionalHooks({ rulesyncHooks, overrideKey });
    }
    if (!factory.supportsPerHookWhen) {
      rulesyncHooks = this.withoutWhenConditionHooks({ rulesyncHooks, overrideKey });
    }
    if (!factory.supportsPerHookArgs) {
      rulesyncHooks = this.withArgsInCommand({
        writesCommandWindows: factory.supportsCommandWindows === true,
        rulesyncHooks,
        overrideKey,
        emittedSharedEvents,
      });
    }
    return rulesyncHooks;
  }

  /**
   * Returns the hooks source with the `args` of command hooks written into
   * `command`. A hook whose arguments mean different things in the shells a
   * tool may use is skipped with a warning. Written without its arguments it
   * would run another command: a guard such as `bash guard.sh` becomes a
   * `bash` that executes the payload on its stdin.
   */
  private withArgsInCommand(params: {
    rulesyncHooks: RulesyncHooks;
    overrideKey: string;
    emittedSharedEvents: ReadonlySet<string>;
    writesCommandWindows: boolean;
  }): RulesyncHooks {
    const { writesCommandWindows, ...rest } = params;
    return this.withoutHooksMatching({
      ...rest,
      describe: (def) => {
        if (!isExecFormHook(def)) return undefined;
        if (withArgsInCommandLine(def, { writesCommandWindows }) !== undefined) return undefined;
        const command = quoteValueForWarning(def.command);
        return withArgsInCommandLine(def, { writesCommandWindows: false }) === undefined
          ? command
          : `${command}, because of its "commandWindows" ${quoteValueForWarning(def.commandWindows)}`;
      },
      rewrite: (def) =>
        isExecFormHook(def) ? withArgsInCommandLine(def, { writesCommandWindows }) : def,
      message: (skipped) =>
        `Skipped hook(s) whose "args" cannot be written for ${this.toolTarget} (only the ${targetsSupporting("supportsPerHookArgs")} hooks formats take a list of arguments, and these arguments are not read the same way by every shell): ${skipped.join(", ")}. Without "args", write the whole command line in "command", quoted for the shell the tool uses.`,
    });
  }

  /**
   * Returns the hooks source without the definitions that carry a
   * matcher-entry `when` condition, warning about each one. Used for targets
   * that cannot express `when` (every target but JetBrains Junie): emitting
   * such a hook without its condition would make it run in every session, so
   * a permission-granting hook scoped by `when` would approve far more than
   * its author meant.
   */
  private withoutWhenConditionHooks(params: {
    rulesyncHooks: RulesyncHooks;
    overrideKey: string;
  }): RulesyncHooks {
    return this.withoutHooksMatching({
      ...params,
      describe: (def) => {
        const condition = isPlainObject(def) ? def.when : undefined;
        return isPlainObject(condition) ? quoteValueForWarning(condition) : undefined;
      },
      message: (skipped) =>
        `Skipped hook(s) with a "when" condition for ${this.toolTarget} (only the ${targetsSupporting("supportsPerHookWhen")} hooks formats support it, and without it the hook would run in every session): ${skipped.join(", ")}`,
    });
  }

  /**
   * `preserveUnownedHooks` for this target: the config file's value when it
   * sets one, otherwise the target's own default (on only for Codebuff).
   */
  private resolvePreserveUnowned(factory: ToolHooksFactory): boolean {
    return this.preserveUnownedHooks ?? factory.class.preservesUnownedByDefault?.() ?? false;
  }

  /**
   * Returns the hooks source without the definitions that carry a per-hook
   * `if` condition, warning about each one. Used for targets that cannot
   * express `if`: emitting such a hook without its condition would make it
   * fire on every call its matcher selects, so a permission-granting hook
   * scoped by `if` would approve far more than its author meant.
   */
  private withoutConditionalHooks(params: {
    rulesyncHooks: RulesyncHooks;
    overrideKey: string;
  }): RulesyncHooks {
    return this.withoutHooksMatching({
      ...params,
      describe: (def) => {
        const condition = isPlainObject(def) ? def.if : undefined;
        if (typeof condition !== "string" || condition.trim() === "") return undefined;
        return quoteValueForWarning(condition);
      },
      message: (skipped) =>
        `Skipped hook(s) with an "if" condition for ${this.toolTarget} (only the ${targetsSupporting("supportsPerHookIf")} hooks formats support it, and without it the hook would run on every call its matcher selects): ${skipped.join(", ")}`,
    });
  }

  /**
   * Returns the hooks source without the definitions `describe` returns a
   * description for (shared and override blocks alike), logging `message`
   * once with every skipped `event (description)`. `rewrite` is applied to the
   * remaining definitions. With `emittedSharedEvents`, a definition on another
   * event of the shared block is left out silently: it is not written anyway.
   */
  private withoutHooksMatching(params: {
    rulesyncHooks: RulesyncHooks;
    overrideKey: string;
    describe: (def: unknown) => string | undefined;
    rewrite?: (def: unknown) => unknown;
    message: (skipped: string[]) => string;
    emittedSharedEvents?: ReadonlySet<string>;
  }): RulesyncHooks {
    const { rulesyncHooks, overrideKey, describe, message, emittedSharedEvents } = params;
    const { rewrite = (def) => def } = params;
    const config = rulesyncHooks.getJson();
    const skipped: string[] = [];
    let isChanged = false;
    const filterHooks = (hooks: unknown, reportedEvents?: ReadonlySet<string>): unknown => {
      if (!isPlainObject(hooks)) return hooks;
      const filtered: Record<string, unknown> = {};
      for (const [event, defs] of Object.entries(hooks)) {
        if (!Array.isArray(defs)) {
          filtered[event] = defs;
          continue;
        }
        filtered[event] = defs.flatMap((def: unknown) => {
          const description = describe(def);
          if (description !== undefined) {
            isChanged = true;
            if (reportedEvents?.has(event) === false) return [];
            skipped.push(`${stripControlCharacters(event)} (${description})`);
            return [];
          }
          const rewritten = rewrite(def);
          isChanged ||= rewritten !== def;
          return [rewritten];
        });
      }
      return filtered;
    };

    const filteredConfig: Record<string, unknown> = {
      ...config,
      hooks: filterHooks(config.hooks, emittedSharedEvents),
    };
    const override = (config as Record<string, unknown>)[overrideKey];
    if (Object.hasOwn(config, overrideKey) && isPlainObject(override)) {
      filteredConfig[overrideKey] = { ...override, hooks: filterHooks(override.hooks) };
    }
    if (!isChanged) return rulesyncHooks;

    if (skipped.length > 0) this.logger.warn(message(skipped));
    return new RulesyncHooks({
      outputRoot: rulesyncHooks.getOutputRoot(),
      relativeDirPath: rulesyncHooks.getRelativeDirPath(),
      relativeFilePath: rulesyncHooks.getRelativeFilePath(),
      fileContent: JSON.stringify(filteredConfig),
      validate: false,
    });
  }

  /**
   * Warns about canonical per-hook fields that this target's hooks format
   * cannot express, so a hook does not silently change behavior on generation.
   * Only canonical definitions are considered: a tool-native field inside an
   * override block is passed through verbatim and honored by that tool.
   */
  private warnAboutDroppedPerHookFields(params: {
    factory: ToolHooksFactory;
    canonicalHooks: HooksConfig["hooks"];
    effectiveHooks: Record<string, unknown[]>;
  }): void {
    const { factory, canonicalHooks, effectiveHooks } = params;
    // Warn that `enabled: false` cannot be expressed by targets whose hooks
    // format carries no per-definition on-disk enable flag (see
    // `supportsPerHookEnabled`); everywhere else the hook is emitted as an
    // ordinary, active hook, so a user who paused one hook would otherwise see
    // it keep firing with no explanation.
    if (!factory.supportsPerHookEnabled) {
      const eventsWithDisabledHooks = emittedEventsWithHook({
        canonicalHooks,
        predicate: (def) => def.enabled === false,
      });
      if (eventsWithDisabledHooks.length > 0) {
        this.logger.warn(
          `Emitting "enabled: false" hook(s) as active for ${this.toolTarget} (only the ${targetsSupporting("supportsPerHookEnabled")} hooks formats support the flag): ${eventsWithDisabledHooks.join(", ")}`,
        );
      }
    }

    // Same idea for the Kiro `confirm` prompt: it asks the user
    // before the command runs, so a target without it would run the hook
    // unconditionally with no explanation.
    if (!factory.supportsPerHookConfirm) {
      const eventsWithConfirmHooks = emittedEventsWithHook({
        canonicalHooks,
        predicate: (def) => def.confirm !== undefined,
      });
      if (eventsWithConfirmHooks.length > 0) {
        this.logger.warn(
          `Emitting hook(s) without their "confirm" prompt for ${this.toolTarget} (only the ${targetsSupporting("supportsPerHookConfirm")} hooks formats support it): ${eventsWithConfirmHooks.join(", ")}`,
        );
      }
    }

    if (factory.startsArgsHooksVerbatim) {
      const eventsWithShellCommands = emittedEventsWithHook({
        canonicalHooks: effectiveHooks,
        predicate: needsShellDespiteArgs,
      });
      if (eventsWithShellCommands.length > 0) {
        this.logger.warn(
          `Hook(s) for ${this.toolTarget} have "args" and a "command" that only a shell can run: ${eventsWithShellCommands.map(stripControlCharacters).join(", ")}. With "args", "command" must be the executable alone: "~", variables and further arguments in it are not expanded, so the hook cannot start.`,
        );
      }
    }

    const { keepsTildeOfArgsHooks } = factory;
    if (keepsTildeOfArgsHooks !== undefined) {
      const eventsWithTilde = emittedEventsWithHook({
        canonicalHooks: effectiveHooks,
        predicate: (def) =>
          startsWithTildeDespiteArgs(def, { allowsEmpty: keepsTildeOfArgsHooks === "non-empty" }),
      });
      if (eventsWithTilde.length > 0) {
        this.logger.warn(
          `Hook(s) for ${this.toolTarget} have "args" and a "command" that starts with "~": ${eventsWithTilde.map(stripControlCharacters).join(", ")}. With "args", ${this.toolTarget} does not expand "~", so the hook cannot start. Write the full path, or leave out "args" and write the whole command line in "command".`,
        );
      }
    }

    // The Kiro `sessionTypes` select the sessions a session hook runs in; any
    // other target runs it in its own sessions, a subagent-only hook included.
    // The deprecated `kiro` adapter skips or reports such hooks itself.
    if (!factory.supportsPerHookSessionTypes && this.toolTarget !== "kiro") {
      const eventsWithSessionTypes = emittedEventsWithHook({
        canonicalHooks,
        predicate: (def) => def.sessionTypes !== undefined,
      });
      if (eventsWithSessionTypes.length > 0) {
        this.logger.warn(
          `Emitting hook(s) without their "sessionTypes" for ${this.toolTarget} (only the ${targetsSupporting("supportsPerHookSessionTypes")} hooks formats support them): ${eventsWithSessionTypes.join(", ")}`,
        );
      }
    }

    // The Factory Droid `commandRegex` narrows a matcher group to the shell
    // commands it matches; without it the hook runs on every command the
    // matcher selects.
    if (!factory.supportsCommandRegex) {
      const eventsWithCommandRegexHooks = emittedEventsWithHook({
        canonicalHooks,
        predicate: (def) => def.commandRegex !== undefined,
      });
      if (eventsWithCommandRegexHooks.length > 0) {
        this.logger.warn(
          `Emitting hook(s) without their "commandRegex" filter for ${this.toolTarget} (only the ${targetsSupporting("supportsCommandRegex")} hooks formats support it, so the hook runs on every command its matcher selects): ${eventsWithCommandRegexHooks.join(", ")}`,
        );
      }
    }
  }

  async convertToolFilesToRulesyncFiles(toolFiles: ToolFile[]): Promise<RulesyncFile[]> {
    const hooks = toolFiles.filter((f): f is ToolHooks => f instanceof ToolHooks);
    // Prefixed for the same reason as the generate direction: `rulesync import`
    // walks several targets, and the converter's warnings do not name one.
    const logger = withToolTargetPrefix({ logger: this.logger, toolTarget: this.toolTarget });
    return hooks.map((h) => {
      const rulesyncHooks = h.toRulesyncHooks({ logger, forConversion: this.forConversion });
      const eventName = this.refuseNonBooleanFailClosed
        ? eventWithNonBooleanFailClosed(rulesyncHooks.getJson())
        : undefined;
      if (eventName !== undefined) {
        throw new Error(
          `Invalid hooks in ${h.getRelativePathFromCwd()}: the "failClosed" of a ${quoteValueForWarning(eventName)} hook is not a boolean. Set it to true or false: dropped, it would leave the hook to the tool's default on a failure, which for most tools is to fail open.`,
        );
      }
      return rulesyncHooks;
    });
  }

  static getToolTargets({
    global = false,
    importOnly = false,
  }: { global?: boolean; importOnly?: boolean } = {}): ToolTarget[] {
    if (global) {
      return importOnly
        ? hooksProcessorToolTargetsGlobalImportable
        : hooksProcessorToolTargetsGlobal;
    }
    return importOnly ? hooksProcessorToolTargetsImportable : hooksProcessorToolTargets;
  }
}
