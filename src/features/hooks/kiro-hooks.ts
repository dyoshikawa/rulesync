import { join } from "node:path";

import { KIRO_AGENTS_DIR_PATH, KIRO_HOOKS_FILE_NAME } from "../../constants/kiro-paths.js";
import type { HooksConfig } from "../../types/hooks.js";
import {
  KIRO_HOOK_EVENTS,
  CANONICAL_TO_KIRO_EVENT_NAMES,
  KIRO_AGENT_CONFIG_NATIVE_EVENT_NAMES,
  KIRO_TO_CANONICAL_EVENT_NAMES,
  safeString,
} from "../../types/hooks.js";
import { readFileContentOrNull } from "../../utils/file.js";
import { blankBom } from "../../utils/jsonc.js";
import type { Logger } from "../../utils/logger.js";
import { lookupOwn } from "../../utils/own-lookup.js";
import * as v from "../../utils/valibot.js";
import { applySharedConfigPatch, sharedConfigFileKey } from "../shared/shared-config-gateway.js";
import {
  fromKiroAgentConfigMatcher,
  type KiroMatchedHook,
  settleDoubledHooks,
  toKiroAgentConfigMatchers,
} from "./kiro-hook-matchers.js";
import type { RulesyncHooks } from "./rulesync-hooks.js";
import { buildImportedHooksConfig } from "./tool-hooks-converter.js";
import {
  ToolHooks,
  type ToolHooksFromRulesyncHooksParams,
  type ToolHooksSettablePaths,
} from "./tool-hooks.js";

/**
 * Convert canonical hooks config to the legacy embedded Kiro agent-config
 * format.
 * Filters shared hooks to KIRO_HOOK_EVENTS, merges config.kiro?.hooks,
 * then maps event names and emits the agent config's hook arrays.
 */
/** Build the agent-config hook entries for a single canonical event's definitions. */
function buildKiroEntriesForEvent({
  eventName,
  definitions,
  logger,
}: {
  eventName: string;
  definitions: HooksConfig["hooks"][string];
  logger?: Logger;
}): unknown[] {
  const warn = (message: string) => logger?.warn(message);
  const entries: KiroMatchedHook<unknown>[] = [];
  for (const def of definitions) {
    if ((def.type ?? "command") !== "command") continue;
    const authored = def.matcher === null || def.matcher === "" ? undefined : def.matcher;
    const matchers =
      authored === undefined
        ? [undefined]
        : toKiroAgentConfigMatchers({ matcher: authored, eventName, warn });
    for (const matcher of matchers) {
      entries.push({
        trigger: eventName,
        matcher,
        action: JSON.stringify(def.command),
        rewritten: matcher !== authored,
        entry: {
          command: def.command,
          ...(matcher !== undefined && { matcher }),
          ...(def.timeout !== undefined &&
            def.timeout !== null &&
            def.timeout > 0 && { timeout_ms: def.timeout }),
          ...(def.cacheTtl !== undefined && { cache_ttl_seconds: def.cacheTtl }),
          ...(def.name !== undefined && def.name !== null && { name: def.name }),
          ...(def.description !== undefined &&
            def.description !== null && { description: def.description }),
        },
      });
    }
  }
  return settleDoubledHooks({ hooks: entries, format: "agent-config", warn });
}

/**
 * Event keys the embedded agent-config format defines: the canonical events it
 * supports plus its own native spellings (`agentSpawn`, `userPromptSubmit`, …).
 *
 * The `kiro` override block is shared with the standalone `.kiro/hooks/*.json`
 * targets, whose vocabulary is different (`PostFileSave`, `PreTaskExec`, …).
 * Passing those through here would write event keys Kiro does not define into
 * `.kiro/agents/default.json`, so they are dropped instead.
 * @see https://kiro.dev/docs/cli/v3/hooks-migration/
 */
const KIRO_AGENT_CONFIG_EVENT_KEYS: ReadonlySet<string> = new Set([
  ...KIRO_HOOK_EVENTS,
  ...KIRO_AGENT_CONFIG_NATIVE_EVENT_NAMES,
]);

/** The canonical session events, and the native name of `sessionStart`. */
const KIRO_SESSION_EVENT_KEYS: ReadonlySet<string> = new Set([
  "sessionStart",
  "sessionEnd",
  "agentSpawn",
]);

/**
 * Handle `sessionTypes`, which this format cannot express, on the session
 * events: a hook that does not run in main sessions is skipped, since it would
 * otherwise start running in them, and the others are written without the
 * field. Both are warned about.
 */
function dropSessionTypes({
  eventName,
  definitions,
  logger,
}: {
  eventName: string;
  definitions: HooksConfig["hooks"][string];
  logger?: Logger;
}): HooksConfig["hooks"][string] {
  if (!KIRO_SESSION_EVENT_KEYS.has(eventName)) return definitions;
  const kept = definitions.filter(
    ({ sessionTypes }) => sessionTypes === undefined || sessionTypes.includes("main"),
  );
  const skipped = definitions.length - kept.length;
  const widened = kept.filter(({ sessionTypes }) => sessionTypes !== undefined).length;
  if (skipped > 0) {
    logger?.warn(
      `Skipped ${skipped} "${eventName}" hook(s) for the deprecated kiro agent config: their "sessionTypes" leave out main sessions, which this format cannot express. They are written for the kiro-cli / kiro-ide targets.`,
    );
  }
  if (widened > 0) {
    logger?.warn(
      `Writing ${widened} "${eventName}" hook(s) without their "sessionTypes" to the deprecated kiro agent config, which cannot select session types.`,
    );
  }
  return kept;
}

function canonicalToKiroHooks({
  config,
  logger,
}: {
  config: HooksConfig;
  logger?: Logger;
}): Record<string, unknown[]> {
  // The `kiro` alias is the sole writer of this format, but the block it reads
  // is shared with the standalone-format targets (see KIRO_HOOKS_OVERRIDE_KEY).
  const overrideKey = "kiro";
  const kiroSupported: Set<string> = new Set(KIRO_HOOK_EVENTS);
  const sharedHooks: HooksConfig["hooks"] = {};
  for (const [event, defs] of Object.entries(config.hooks)) {
    if (kiroSupported.has(event)) {
      sharedHooks[event] = defs;
    }
  }
  // Tool-specific overrides bypass the KIRO_HOOK_EVENTS filter by design —
  // users who define tool-level overrides are expected to know the target
  // tool's event surface — but only within this format's own vocabulary: the
  // block is shared with the standalone-format targets, whose triggers this
  // file cannot express.
  const overrideHooks: HooksConfig["hooks"] = {};
  const droppedEvents: string[] = [];
  for (const [event, defs] of Object.entries(config[overrideKey]?.hooks ?? {})) {
    if (KIRO_AGENT_CONFIG_EVENT_KEYS.has(event)) {
      overrideHooks[event] = defs;
    } else {
      droppedEvents.push(event);
    }
  }
  if (droppedEvents.length > 0) {
    logger?.warn(
      `Skipped hook event(s) from the "kiro" override block for the deprecated kiro agent config (no event key of that format): ${droppedEvents.join(", ")}. They are emitted for the kiro-cli / kiro-ide targets, which read the same block.`,
    );
  }
  const effectiveHooks: HooksConfig["hooks"] = {
    ...sharedHooks,
    ...overrideHooks,
  };
  const kiro: Record<string, unknown[]> = {};
  for (const [eventName, definitions] of Object.entries(effectiveHooks)) {
    const kiroEventName =
      lookupOwn({ record: CANONICAL_TO_KIRO_EVENT_NAMES, key: eventName }) ?? eventName;
    const entries = buildKiroEntriesForEvent({
      eventName: kiroEventName,
      definitions: dropSessionTypes({ eventName, definitions, logger }),
      logger,
    });
    if (entries.length > 0) {
      if (kiro[kiroEventName]) {
        kiro[kiroEventName].push(...entries);
      } else {
        kiro[kiroEventName] = entries;
      }
    }
  }
  return kiro;
}

/**
 * Hook entry as stored in each event's array of the agent config.
 * Uses `v.looseObject` so that unknown fields added by future Kiro
 * versions are accepted and silently ignored during import.
 */
const KiroHookEntrySchema = v.looseObject({
  command: v.optional(safeString),
  matcher: v.optional(v.string()),
  timeout_ms: v.optional(v.number()),
  cache_ttl_seconds: v.optional(v.pipe(v.number(), v.minValue(0))),
  name: v.optional(v.string()),
  description: v.optional(v.string()),
});
type KiroHookEntry = v.InferOutput<typeof KiroHookEntrySchema>;

function importCacheTtl(entry: KiroHookEntry): { cacheTtl?: number } {
  if (entry.cache_ttl_seconds === undefined) return {};
  return { cacheTtl: entry.cache_ttl_seconds };
}

/**
 * Extract hooks from the Kiro agent config into canonical format.
 */
function kiroHooksToCanonical(kiroHooks: unknown): HooksConfig["hooks"] {
  if (kiroHooks === null || kiroHooks === undefined || typeof kiroHooks !== "object") {
    return {};
  }
  const canonical: HooksConfig["hooks"] = {};
  for (const [kiroEventName, entries] of Object.entries(kiroHooks)) {
    const eventName =
      lookupOwn({ record: KIRO_TO_CANONICAL_EVENT_NAMES, key: kiroEventName }) ?? kiroEventName;
    if (!Array.isArray(entries)) continue;
    const defs: HooksConfig["hooks"][string] = [];
    for (const rawEntry of entries) {
      const parseResult = v.safeParse(KiroHookEntrySchema, rawEntry);
      if (!parseResult.success) continue;
      const entry = parseResult.data;
      if (!entry.command) continue;
      defs.push({
        type: "command",
        command: entry.command,
        ...(entry.matcher !== undefined &&
          entry.matcher !== null &&
          entry.matcher !== "" && {
            matcher: fromKiroAgentConfigMatcher({
              matcher: entry.matcher,
              eventName: kiroEventName,
            }),
          }),
        ...(entry.timeout_ms !== undefined &&
          entry.timeout_ms !== null && { timeout: entry.timeout_ms }),
        ...importCacheTtl(entry),
        ...(entry.name !== undefined && entry.name !== null && { name: entry.name }),
        ...(entry.description !== undefined &&
          entry.description !== null && { description: entry.description }),
      });
    }
    if (defs.length > 0) {
      canonical[eventName] = defs;
    }
  }
  return canonical;
}

/**
 * Hooks generator for the deprecated `kiro` alias: the embedded hook block of
 * `.kiro/agents/default.json`.
 *
 * Kiro's hooks migration guide states this format "does not work in 3.0", so
 * the `kiro-cli` target writes the standalone `.kiro/hooks/*.json` v1 format
 * instead ({@link import("./kiro-cli-hooks.js").KiroCliHooks}). It is kept here
 * so an existing agent config still round-trips.
 *
 * @see https://kiro.dev/docs/cli/v3/hooks-migration/
 */
export class KiroHooks extends ToolHooks {
  override isDeletable(): boolean {
    return false;
  }

  static getSettablePaths(_options: { global?: boolean } = {}): ToolHooksSettablePaths {
    return { relativeDirPath: KIRO_AGENTS_DIR_PATH, relativeFilePath: KIRO_HOOKS_FILE_NAME };
  }

  protected static override getMissingFileContent(): string {
    return "{}";
  }

  static async fromRulesyncHooks({
    outputRoot = process.cwd(),
    rulesyncHooks,
    validate = true,
    global = false,
    logger,
  }: ToolHooksFromRulesyncHooksParams & { global?: boolean }): Promise<KiroHooks> {
    const paths = KiroHooks.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const existingContent = (await readFileContentOrNull(filePath)) ?? JSON.stringify({}, null, 2);
    const config = rulesyncHooks.getJson();
    const kiroHooks = canonicalToKiroHooks({ config, logger });
    const fileContent = applySharedConfigPatch({
      fileKey: sharedConfigFileKey(paths),
      feature: "hooks",
      existingContent,
      patch: { hooks: kiroHooks },
      filePath,
    });
    return new KiroHooks({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent,
      validate,
    });
  }

  toRulesyncHooks({ logger }: { logger?: Logger } = {}): RulesyncHooks {
    const agentConfig: { hooks?: unknown } = this.parseFileContentOrThrow({
      displayName: "Kiro",
      parse: (fileContent) => JSON.parse(blankBom(fileContent)),
    });
    const hooks = kiroHooksToCanonical(agentConfig.hooks);
    return this.toRulesyncHooksDefault({
      fileContent: JSON.stringify(
        // The embedded format has one writer left, so the override key is fixed.
        buildImportedHooksConfig({ logger, hooks, overrideKey: "kiro" }),
        null,
        2,
      ),
    });
  }
}
