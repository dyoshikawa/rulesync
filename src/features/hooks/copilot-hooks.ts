import { join } from "node:path";

import {
  COPILOT_GLOBAL_HOOKS_DIR_PATH,
  COPILOT_GLOBAL_HOOKS_FILE_NAME,
  COPILOT_HOOKS_DIR_PATH,
  COPILOT_HOOKS_FILE_NAME,
} from "../../constants/copilot-paths.js";
import type { HooksConfig } from "../../types/hooks.js";
import {
  COPILOT_TO_CANONICAL_EVENT_NAMES,
  CANONICAL_TO_COPILOT_EVENT_NAMES,
  COPILOT_HOOK_EVENTS,
  COPILOT_MATCHER_HOOK_EVENTS,
  HookDefinitionSchema,
} from "../../types/hooks.js";
import { readFileContentOrNull } from "../../utils/file.js";
import { blankBom } from "../../utils/jsonc.js";
import type { Logger } from "../../utils/logger.js";
import { compact } from "../../utils/object.js";
import { lookupOwn } from "../../utils/own-lookup.js";
import * as v from "../../utils/valibot.js";
import { joinUnmatchableNameList } from "./hook-matcher-tool-names.js";
import type { RulesyncHooks } from "./rulesync-hooks.js";
import { buildImportedHooksConfig } from "./tool-hooks-converter.js";
import {
  ToolHooks,
  type ToolHooksFromFileParams,
  type ToolHooksFromRulesyncHooksParams,
  type ToolHooksSettablePaths,
} from "./tool-hooks.js";

/**
 * Copilot hook entry as stored in .github/hooks/copilot-hooks.json.
 *
 * The canonical `shell` selector chooses `bash` or `powershell`; without it the
 * portable `command` field is written, which upstream copies to both when
 * neither is present. Note the cloud agent runs hooks in a Linux sandbox and
 * honors only `bash` and `command` — a `powershell` entry is ignored there.
 * VS Code reads the same file and maps `bash` to `osx` / `linux` and
 * `powershell` to `windows`; it also documents its own per-OS overrides
 * (`windows`, `linux`, `osx`) next to `command`, which are typed here so an
 * entry that uses them instead of a shell field is not mistaken for one
 * without a command.
 *
 * An optional `matcher` regex is honored on the events in
 * {@link COPILOT_MATCHER_HOOK_EVENTS}. The VS Code per-OS override fields come
 * from the legacy Local hooks reference and are kept for existing files.
 *
 * `http` entries (`url`, `headers`, `allowedEnvVars`, `timeoutSec`) POST the
 * hook payload as JSON. The hooks reference documents them for the cloud
 * agent, whose filesystem is ephemeral, as the way to keep hook output past
 * the job; VS Code documents only `command` entries.
 *
 * @see https://docs.github.com/en/copilot/reference/hooks-reference
 * @see https://code.visualstudio.com/docs/agent-customization/hooks
 * @see https://code.visualstudio.com/docs/agents/reference/hooks-reference
 */
const CopilotHookEntrySchema = v.looseObject({
  type: v.string(),
  matcher: v.optional(v.string()),
  bash: v.optional(v.string()),
  powershell: v.optional(v.string()),
  command: v.optional(v.string()),
  windows: v.optional(v.string()),
  linux: v.optional(v.string()),
  osx: v.optional(v.string()),
  url: v.optional(v.string()),
  headers: v.optional(v.record(v.string(), v.string())),
  allowedEnvVars: v.optional(v.array(v.string())),
  cwd: v.optional(v.string()),
  env: v.optional(v.record(v.string(), v.string())),
  timeoutSec: v.optional(v.number()),
  // Alias for `timeoutSec`, used only when `timeoutSec` is absent, matching how
  // the Copilot CLI sibling reads the two spellings.
  timeout: v.optional(v.number()),
});

type CopilotHookEntry = v.InferOutput<typeof CopilotHookEntrySchema>;

type HookDefinition = HooksConfig["hooks"][string][number];

/**
 * Build a Copilot `http` entry. `url`, `headers` and `allowedEnvVars` are
 * canonical keys, so they are filtered out of `rest` and written explicitly.
 */
function toCopilotHttpEntry(def: HookDefinition, rest: Record<string, unknown>): CopilotHookEntry {
  return {
    type: "http",
    ...(def.matcher && { matcher: def.matcher }),
    ...compact({
      url: def.url,
      headers: def.headers,
      allowedEnvVars: def.allowedEnvVars,
      timeoutSec: def.timeout,
    }),
    ...rest,
  };
}

/**
 * Build a Copilot `command` entry. The command goes into the field named by
 * the canonical `shell` selector, or the portable `command` field.
 */
function toCopilotCommandEntry(
  def: HookDefinition,
  rest: Record<string, unknown>,
): CopilotHookEntry {
  const commandField = def.shell ?? "command";
  return {
    type: "command",
    ...(def.matcher && { matcher: def.matcher }),
    ...(def.command !== undefined && def.command !== null && { [commandField]: def.command }),
    // `env` is a canonical field Copilot supports natively on command
    // hooks. It is filtered out of `rest` as a canonical key, so without
    // this an authored `env` never reached the generated file.
    ...(def.env !== undefined && { env: def.env }),
    ...(def.timeout !== undefined && def.timeout !== null && { timeoutSec: def.timeout }),
    ...rest,
  };
}

/** Read a Copilot `http` entry back into a canonical definition. */
function fromCopilotHttpEntry(entry: CopilotHookEntry): HookDefinition {
  return {
    type: "http",
    ...(entry.matcher !== undefined && entry.matcher !== "" && { matcher: entry.matcher }),
    ...compact({
      url: entry.url,
      headers: entry.headers,
      allowedEnvVars: entry.allowedEnvVars,
      timeout: entry.timeoutSec ?? entry.timeout,
    }),
  };
}

/**
 * Convert canonical hooks config to Copilot format.
 * Filters shared hooks to COPILOT_HOOK_EVENTS, merges config.copilot?.hooks,
 * then converts to Copilot event names and field format.
 *
 * The command field is chosen by the canonical `shell` selector, falling back to
 * the portable `command` field — never by the platform Rulesync happens to run
 * on. Keying it off `process.platform` meant a file generated on Windows carried
 * only `powershell`, which the Linux-sandboxed cloud agent ignores outright, so
 * the hook silently never ran; it also made the output differ per generating
 * machine, which shows up as churn for anyone who checks the file in (the cloud
 * agent reads it from the repository).
 */
function canonicalToCopilotHooks(
  config: HooksConfig,
  logger?: Logger,
): Record<string, CopilotHookEntry[]> {
  // Keys outside the canonical schema pass through verbatim; canonical keys
  // Copilot has no field for are dropped. That includes JetBrains Junie's
  // `id`, `when` and `effort`: a hook carrying `when` is skipped before it
  // gets here (HooksProcessor), and `id` / `effort` mean nothing to Copilot.
  const canonicalSchemaKeys = Object.keys(HookDefinitionSchema.entries);
  const supported: Set<string> = new Set(COPILOT_HOOK_EVENTS);
  const sharedConfigHooks: HooksConfig["hooks"] = {};
  for (const [event, defs] of Object.entries(config.hooks)) {
    if (supported.has(event)) {
      sharedConfigHooks[event] = defs;
    }
  }
  const effectiveHooks: HooksConfig["hooks"] = {
    ...sharedConfigHooks,
    ...config.copilot?.hooks,
  };
  const matcherEvents: Set<string> = new Set(COPILOT_MATCHER_HOOK_EVENTS);
  const copilot: Record<string, CopilotHookEntry[]> = {};
  const httpEvents = new Set<string>();
  for (const [eventName, definitions] of Object.entries(effectiveHooks)) {
    const matcherSupported = matcherEvents.has(eventName);
    const copilotEventName =
      lookupOwn({ record: CANONICAL_TO_COPILOT_EVENT_NAMES, key: eventName }) ?? eventName;
    const entries: CopilotHookEntry[] = [];
    for (const authoredDef of definitions) {
      // Copilot tests the matcher as `^(?:...)$`.
      const def = authoredDef.matcher
        ? {
            ...authoredDef,
            matcher: joinUnmatchableNameList({ matcher: authoredDef.matcher, eventName }),
          }
        : authoredDef;
      const hookType = def.type ?? "command";

      // The hooks reference documents `matcher` filtering on a fixed set of
      // events, and the VS Code Copilot harness applies the same rules (only
      // the legacy Local harness ignores matchers). On any other event an
      // entry that depends on a matcher is dropped rather than emitted
      // unscoped; the processor reports it as a skipped matcher hook.
      if (def.matcher && !matcherSupported) continue;
      if (hookType !== "command" && hookType !== "http") continue;

      const rest = Object.fromEntries(
        Object.entries(def).filter(([k]) => !canonicalSchemaKeys.includes(k)),
      );

      if (hookType === "http") {
        entries.push(toCopilotHttpEntry(def, rest));
        httpEvents.add(copilotEventName);
      } else {
        entries.push(toCopilotCommandEntry(def, rest));
      }
    }

    if (entries.length > 0) {
      copilot[copilotEventName] = entries;
    }
  }
  warnAboutHttpHooks([...httpEvents], logger);
  return copilot;
}

function warnAboutHttpHooks(httpEvents: string[], logger?: Logger): void {
  if (httpEvents.length === 0) return;
  logger?.warn(
    `Copilot http hook(s) on ${httpEvents.join(", ")} are run by the Copilot cloud agent (and Copilot CLI), but VS Code runs only command hooks and ignores them. The cloud agent firewall allows only GitHub and Copilot hosts by default, so the hook URL's host needs an admin-configured allow rule.`,
  );
}

/**
 * Resolve the command and its shell selector from a Copilot hook entry.
 *
 * - If only one shell-specific field is present, use it and record the shell,
 *   so a re-export writes the same field back.
 * - If both are present, take `bash` and warn. The choice is deliberately not
 *   platform-dependent: the cloud agent runs hooks in a Linux sandbox and
 *   ignores `powershell` entirely, and importing on Windows must not produce a
 *   different canonical config than importing the same file on Linux.
 * - Otherwise fall back to the portable `command` field, leaving `shell` unset
 *   so a re-export renders the portable field again.
 */
function resolveImportCommand(
  entry: CopilotHookEntry,
  logger?: Logger,
): { command?: string; shell?: "bash" | "powershell" } {
  const hasBash = typeof entry.bash === "string";
  const hasPowershell = typeof entry.powershell === "string";
  if (hasBash && hasPowershell) {
    logger?.warn(
      "Copilot hook has both bash and powershell commands; using bash and ignoring powershell, which the Linux-sandboxed cloud agent does not run.",
    );
    return { command: entry.bash, shell: "bash" };
  } else if (hasBash) {
    return { command: entry.bash, shell: "bash" };
  } else if (hasPowershell) {
    return { command: entry.powershell, shell: "powershell" };
  }
  return typeof entry.command === "string" ? { command: entry.command } : {};
}

/**
 * Extract the non-command fields preserved across import.
 *
 * Generate re-emits any non-canonical key verbatim through `rest`, so a key
 * dropped here does not survive an import → generate round trip. `cwd` is a
 * documented Copilot hook field and was previously lost that way, as were the
 * VS Code per-OS overrides `windows` / `linux` / `osx`: an entry authored with
 * only those (no `command`) imported as a hook with no command at all and was
 * regenerated empty.
 *
 * @see https://docs.github.com/en/copilot/reference/hooks-reference
 * @see https://docs.github.com/en/copilot/concepts/agents/coding-agent/about-hooks
 * @see https://code.visualstudio.com/docs/agents/reference/hooks-reference
 */
function importPassthrough(entry: CopilotHookEntry): Record<string, unknown> {
  const passthrough: Record<string, unknown> = {};
  if (entry.cwd !== undefined) passthrough.cwd = entry.cwd;
  if (entry.env !== undefined) passthrough.env = entry.env;
  for (const key of OS_OVERRIDE_KEYS) {
    if (entry[key] !== undefined) passthrough[key] = entry[key];
  }
  return passthrough;
}

const OS_OVERRIDE_KEYS = ["windows", "linux", "osx"] as const;

function hasOsOverride(passthrough: Record<string, unknown>): boolean {
  return OS_OVERRIDE_KEYS.some((key) => passthrough[key] !== undefined);
}

/**
 * Extract hooks from Copilot hooks JSON into canonical format.
 * Copilot format: { version: 1, hooks: { eventName: [...hookEntries] } }
 */
function copilotHooksToCanonical(copilotHooks: unknown, logger?: Logger): HooksConfig["hooks"] {
  if (copilotHooks === null || copilotHooks === undefined || typeof copilotHooks !== "object") {
    return {};
  }

  const canonical: HooksConfig["hooks"] = {};
  for (const [copilotEventName, hookEntries] of Object.entries(copilotHooks)) {
    const eventName =
      lookupOwn({ record: COPILOT_TO_CANONICAL_EVENT_NAMES, key: copilotEventName }) ??
      copilotEventName;
    if (!Array.isArray(hookEntries)) continue;
    const defs: HooksConfig["hooks"][string] = [];
    for (const rawEntry of hookEntries) {
      const parseResult = v.safeParse(CopilotHookEntrySchema, rawEntry);
      if (!parseResult.success) continue;
      const entry = parseResult.data;
      if (entry.type === "http") {
        defs.push(fromCopilotHttpEntry(entry));
        continue;
      }
      const { command, shell } = resolveImportCommand(entry, logger);
      const timeout = entry.timeoutSec ?? entry.timeout;
      const passthrough = importPassthrough(entry);
      if (command === undefined && hasOsOverride(passthrough)) {
        // Imported into the shared `hooks` block, where every other target
        // reads the canonical `command` and would emit a hook without one.
        logger?.warn(
          `Copilot hook on '${copilotEventName}' has only VS Code per-OS overrides (windows/linux/osx) and no portable command; it is preserved for copilot, but other targets will generate it without a command until a \`command\` is added.`,
        );
      }

      defs.push({
        type: "command",
        // Kept on any event so the entry round-trips; generate re-emits it on
        // the matcher-aware events and skips the entry elsewhere.
        ...(entry.matcher !== undefined && entry.matcher !== "" && { matcher: entry.matcher }),
        ...(command !== undefined && { command }),
        ...(shell !== undefined && { shell }),
        ...(timeout !== undefined && { timeout }),
        ...passthrough,
      });
    }
    if (defs.length > 0) {
      canonical[eventName] = defs;
    }
  }
  return canonical;
}

export class CopilotHooks extends ToolHooks {
  static getSettablePaths({ global = false }: { global?: boolean } = {}): ToolHooksSettablePaths {
    if (global) {
      return {
        relativeDirPath: COPILOT_GLOBAL_HOOKS_DIR_PATH,
        relativeFilePath: COPILOT_GLOBAL_HOOKS_FILE_NAME,
      };
    }
    return {
      relativeDirPath: COPILOT_HOOKS_DIR_PATH,
      relativeFilePath: COPILOT_HOOKS_FILE_NAME,
    };
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
    global = false,
  }: ToolHooksFromFileParams): Promise<CopilotHooks> {
    const paths = CopilotHooks.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const fileContent = (await readFileContentOrNull(filePath)) ?? '{"hooks":{}}';
    return new CopilotHooks({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent,
      validate,
      global,
    });
  }

  static async fromRulesyncHooks({
    outputRoot = process.cwd(),
    rulesyncHooks,
    validate = true,
    global = false,
    logger,
  }: ToolHooksFromRulesyncHooksParams & {
    global?: boolean;
  }): Promise<CopilotHooks> {
    const paths = CopilotHooks.getSettablePaths({ global });
    const config = rulesyncHooks.getJson();
    const copilotHooks = canonicalToCopilotHooks(config, logger);
    const fileContent = JSON.stringify({ version: 1, hooks: copilotHooks }, null, 2);
    return new CopilotHooks({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent,
      validate,
      global,
    });
  }

  toRulesyncHooks(options?: { logger?: Logger }): RulesyncHooks {
    const parsed: { version?: number; hooks?: unknown } = this.parseFileContentOrThrow({
      displayName: "Copilot",
      parse: (fileContent) => JSON.parse(blankBom(fileContent)),
    });
    const hooks = copilotHooksToCanonical(parsed.hooks, options?.logger);
    return this.toRulesyncHooksDefault({
      fileContent: JSON.stringify(
        buildImportedHooksConfig({ logger: options?.logger, hooks, overrideKey: "copilot" }),
        null,
        2,
      ),
    });
  }
}
