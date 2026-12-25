import { join } from "node:path";

import {
  FREEHAND_CONFIG_FILE_MODE,
  FREEHAND_CONFIG_FILE_NAME,
} from "../../constants/freehand-paths.js";
import type { SharedWritePath } from "../../lib/shared-file-derive.js";
import type { ValidationResult } from "../../types/ai-file.js";
import {
  CANONICAL_TO_FREEHAND_EVENT_NAMES,
  FREEHAND_HOOK_EVENTS,
  FREEHAND_MATCHER_HOOK_EVENTS,
  FREEHAND_TO_CANONICAL_EVENT_NAMES,
  type HookDefinition,
  type HooksConfig,
} from "../../types/hooks.js";
import { formatError } from "../../utils/error.js";
import { readFileContentOrNull } from "../../utils/file.js";
import {
  getFreehandConfigSharedFileKey,
  getFreehandRelativeDirPath,
  getFreehandRulesyncOutputRoot,
  getFreehandSharedConfigWritePaths,
  warnOnReadableLinkedFreehandConfig,
  warnOnReplacedFreehandConfigKey,
} from "../../utils/freehand.js";
import type { Logger } from "../../utils/logger.js";
import { lookupOwn } from "../../utils/own-lookup.js";
import { isPrototypePollutionKey } from "../../utils/prototype-pollution.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";
import { isPlainObject } from "../../utils/type-guards.js";
import { applySharedConfigPatch, parseSharedConfigFile } from "../shared/shared-config-gateway.js";
import { exactMatcherNames } from "./hook-matcher-tool-names.js";
import type { RulesyncHooks } from "./rulesync-hooks.js";
import { buildImportedHooksConfig } from "./tool-hooks-converter.js";
import {
  ToolHooks,
  type ToolHooksForDeletionParams,
  type ToolHooksFromFileParams,
  type ToolHooksFromRulesyncHooksParams,
  type ToolHooksSettablePaths,
} from "./tool-hooks.js";

/** One entry of a Freehand `hooks.<event>` list. */
type FreehandHookEntry = { command: string; timeout_s?: number };

const SUPPORTED_EVENTS: ReadonlySet<string> = new Set(FREEHAND_HOOK_EVENTS);
const MATCHER_EVENTS: ReadonlySet<string> = new Set(FREEHAND_MATCHER_HOOK_EVENTS);

/** A matcher that selects every tool. */
const MATCH_ALL_MATCHERS: ReadonlySet<string> = new Set(["", "*", ".*"]);

/**
 * Names the shell tool goes by in the matchers of the tools rulesync's hooks
 * come from (Claude Code's `Bash`, the `shell` of others). Freehand's one tool
 * is bash, so a tool hook whose matcher selects one of these runs there.
 */
const SHELL_TOOL_NAMES = ["Bash", "shell"];

/** The matcher imported `pre_bash` / `post_bash` hooks get. */
const FREEHAND_BASH_MATCHER = "Bash";

/** Freehand clamps a hook's `timeout_s` to this many seconds. */
const FREEHAND_MAX_TIMEOUT_S = 120;

/** Whether a canonical tool matcher selects the shell tool. */
function matcherSelectsShell(matcher: string): boolean {
  const names = exactMatcherNames(matcher)?.map((name) => name.toLowerCase());
  if (names && SHELL_TOOL_NAMES.some((name) => names.includes(name.toLowerCase()))) return true;
  const trimmed = matcher.trim();
  if (MATCH_ALL_MATCHERS.has(trimmed)) return true;
  try {
    const pattern = new RegExp(`^(?:${trimmed})$`, "i");
    return SHELL_TOOL_NAMES.some((name) => pattern.test(name));
  } catch {
    return SHELL_TOOL_NAMES.some((name) => name.toLowerCase() === trimmed.toLowerCase());
  }
}

/**
 * Build the entries for one Freehand event from canonical definitions,
 * warning about what Freehand cannot express.
 */
function definitionsToEntries({
  sourceEvent,
  nativeEvent,
  definitions,
  logger,
}: {
  sourceEvent: string;
  nativeEvent: string;
  definitions: HookDefinition[];
  logger?: Logger;
}): FreehandHookEntry[] {
  const entries: FreehandHookEntry[] = [];
  for (const def of definitions) {
    if ((def.type ?? "command") !== "command" || typeof def.command !== "string") {
      // Non-command hook types are reported centrally by the processor.
      continue;
    }
    if (def.command.trim() === "") continue;
    if (typeof def.matcher === "string" && def.matcher.trim() !== "") {
      if (!MATCHER_EVENTS.has(sourceEvent)) {
        // The processor already reported this matcher hook as skipped.
        continue;
      }
      if (!matcherSelectsShell(def.matcher)) {
        logger?.warn(
          `Freehand runs "${nativeEvent}" hooks only around its bash tool, the one tool it has: the "${sourceEvent}" hook with matcher ${quoteValueForWarning(def.matcher)} is skipped.`,
        );
        continue;
      }
    }
    if (nativeEvent === "pre_bash") {
      if (def.async === true || def.asyncRewake === true) {
        logger?.warn(
          `Freehand waits for every "pre_bash" hook before the command runs and has no background hooks: the ${def.asyncRewake === true ? "asyncRewake" : "async"} "${sourceEvent}" hook ${quoteValueForWarning(def.command)} would block each bash command, so it is skipped.`,
        );
        continue;
      }
    }
    const entry: FreehandHookEntry = { command: def.command };
    if (typeof def.timeout === "number") {
      if (def.timeout > FREEHAND_MAX_TIMEOUT_S) {
        logger?.warn(
          `Freehand caps a hook at ${FREEHAND_MAX_TIMEOUT_S} seconds: the ${def.timeout}-second timeout of the "${sourceEvent}" hook is cut to ${FREEHAND_MAX_TIMEOUT_S} seconds there.`,
        );
      }
      entry.timeout_s = def.timeout;
    }
    entries.push(entry);
  }
  return entries;
}

/** Convert the canonical hooks config into Freehand's `hooks` object. */
function canonicalToFreehandHooks({
  config,
  logger,
}: {
  config: HooksConfig;
  logger?: Logger;
}): Record<string, FreehandHookEntry[]> {
  const shared: HooksConfig["hooks"] = {};
  for (const [event, defs] of Object.entries(config.hooks)) {
    if (SUPPORTED_EVENTS.has(event)) shared[event] = defs;
  }
  const effective: HooksConfig["hooks"] = { ...shared, ...config.freehand?.hooks };

  const result: Record<string, FreehandHookEntry[]> = {};
  for (const [event, defs] of Object.entries(effective)) {
    if (isPrototypePollutionKey(event) || !SUPPORTED_EVENTS.has(event)) {
      // Unknown keys can only come from the override block, whose unknown
      // keys the processor reports.
      continue;
    }
    const nativeEvent = lookupOwn({ record: CANONICAL_TO_FREEHAND_EVENT_NAMES, key: event });
    if (nativeEvent === undefined) continue;
    const entries = definitionsToEntries({
      sourceEvent: event,
      nativeEvent,
      definitions: defs,
      logger,
    });
    // `preToolUse` and `beforeShellExecution` (and their post twins) share
    // one Freehand event, so their entries are appended in source order.
    if (entries.length > 0) result[nativeEvent] = [...(result[nativeEvent] ?? []), ...entries];
  }
  if (result.pre_bash !== undefined) {
    logger?.warn(
      `Freehand runs the preToolUse / beforeShellExecution hook(s) ${result.pre_bash.map(({ command }) => quoteValueForWarning(command)).join(", ")} as "pre_bash" hooks: they get {"event", "session", "cwd", "command"} on stdin (not Claude Code's payload), and only a non-zero exit blocks the command; a JSON decision on stdout is not read.`,
    );
  }
  return result;
}

/**
 * Read one Freehand `hooks.<event>` value back. Freehand accepts a command
 * string, a `{ "command", "timeout_s" }` object, or a list of either.
 * @see https://github.com/microsoft/FreeHand/blob/v0.1.6/src/freehand/hooks.py
 */
function readFreehandEntries(value: unknown): HookDefinition[] {
  const list = typeof value === "string" || isPlainObject(value) ? [value] : value;
  if (!Array.isArray(list)) return [];
  const definitions: HookDefinition[] = [];
  for (const item of list) {
    if (typeof item === "string" && item.trim() !== "") {
      definitions.push({ type: "command", command: item.trim() });
    } else if (
      isPlainObject(item) &&
      typeof item.command === "string" &&
      item.command.trim() !== ""
    ) {
      definitions.push({
        type: "command",
        command: item.command.trim(),
        ...(typeof item.timeout_s === "number" && { timeout: item.timeout_s }),
      });
    }
  }
  return definitions;
}

/** Reverse {@link canonicalToFreehandHooks} for a raw `hooks` object. */
function freehandHooksToCanonical(hooks: unknown): HooksConfig["hooks"] {
  const canonical: HooksConfig["hooks"] = {};
  if (!isPlainObject(hooks)) return canonical;
  for (const [key, value] of Object.entries(hooks)) {
    const event = lookupOwn({ record: FREEHAND_TO_CANONICAL_EVENT_NAMES, key });
    // Freehand runs only its four events, so any other key is not a hook.
    if (event === undefined) continue;
    // `pre_bash` / `post_bash` run around bash only, so they come back as tool
    // hooks scoped to `Bash`: a matcher-less tool hook would run around every
    // tool in the other targets.
    const matcher = key === "pre_bash" || key === "post_bash" ? FREEHAND_BASH_MATCHER : undefined;
    const definitions = readFreehandEntries(value).map((definition) =>
      matcher === undefined ? definition : { ...definition, matcher },
    );
    if (definitions.length > 0) canonical[event] = definitions;
  }
  return canonical;
}

/**
 * Freehand lifecycle hooks, global scope only.
 *
 * Freehand reads hooks only from `hooks` in the user settings file
 * `~/.freehand/config.json` (or `$FREEHAND_HOME/config.json`); a repository
 * cannot add one. Its four events map to `sessionStart`, `preToolUse` /
 * `beforeShellExecution`, `postToolUse` / `afterShellExecution` (bash only)
 * and `stop`; import reads the bash events back as tool hooks with a `Bash`
 * matcher. Each hook gets a JSON event object on
 * stdin (not Claude Code's payload) and any non-zero exit of a `pre_bash` hook
 * blocks the command. The file holds every other Freehand setting, so only the
 * `hooks` key is replaced and the file is never deleted.
 *
 * @see https://github.com/microsoft/FreeHand/blob/v0.1.6/src/freehand/hooks.py
 * @see https://github.com/microsoft/FreeHand/blob/v0.1.6/docs/config.md
 */
export class FreehandHooks extends ToolHooks {
  static getSettablePaths({ global = false }: { global?: boolean } = {}): ToolHooksSettablePaths {
    return {
      relativeDirPath: getFreehandRelativeDirPath({ global }),
      relativeFilePath: FREEHAND_CONFIG_FILE_NAME,
    };
  }

  /**
   * Both spellings of `config.json` (under `.freehand/`, and at the root of
   * `FREEHAND_HOME`), so the write-order derivation does not depend on the
   * environment of the process that loads it.
   */
  static getExtraSharedWritePaths(): SharedWritePath[] {
    return getFreehandSharedConfigWritePaths();
  }

  override isDeletable(): boolean {
    return false;
  }

  override getFileMode(): number {
    return FREEHAND_CONFIG_FILE_MODE;
  }

  override enforcesFileMode(): boolean {
    return true;
  }

  private parseConfig(): Record<string, unknown> {
    return parseSharedConfigFile({
      fileKey: getFreehandConfigSharedFileKey({ global: this.global }),
      fileContent: this.fileContent,
      filePath: join(this.relativeDirPath, this.relativeFilePath),
    });
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
    global = false,
  }: ToolHooksFromFileParams): Promise<FreehandHooks> {
    const paths = FreehandHooks.getSettablePaths({ global });
    const fileContent =
      (await readFileContentOrNull(
        join(outputRoot, paths.relativeDirPath, paths.relativeFilePath),
      )) ?? "{}";
    return new FreehandHooks({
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
  }: ToolHooksFromRulesyncHooksParams & { global?: boolean }): Promise<FreehandHooks> {
    const paths = FreehandHooks.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const existingContent = (await readFileContentOrNull(filePath)) ?? "";
    const hooks = canonicalToFreehandHooks({ config: rulesyncHooks.getJson(), logger });
    const fileKey = getFreehandConfigSharedFileKey({ global });
    const generated = Object.keys(hooks).length > 0 ? hooks : undefined;
    await warnOnReadableLinkedFreehandConfig({ filePath, logger });
    warnOnReplacedFreehandConfigKey({
      existingContent,
      fileKey,
      key: "hooks",
      generated,
      filePath,
      logger,
    });
    return new FreehandHooks({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent: applySharedConfigPatch({
        fileKey,
        feature: "hooks",
        existingContent,
        patch: { hooks: generated },
        filePath,
        logger,
      }),
      validate,
      global,
    });
  }

  toRulesyncHooks({ logger }: { logger?: Logger } = {}): RulesyncHooks {
    const config: Record<string, unknown> = this.parseFileContentOrThrow({
      displayName: "Freehand",
      parse: () => this.parseConfig(),
    });
    return this.toRulesyncHooksDefault({
      fileContent: JSON.stringify(
        buildImportedHooksConfig({
          logger,
          hooks: freehandHooksToCanonical(config.hooks),
          overrideKey: "freehand",
        }),
        null,
        2,
      ),
      outputRoot: getFreehandRulesyncOutputRoot({
        nativeOutputRoot: this.outputRoot,
        global: this.global,
      }),
    });
  }

  validate(): ValidationResult {
    try {
      this.parseConfig();
      return { success: true, error: null };
    } catch (error) {
      return {
        success: false,
        error: new Error(`Failed to parse Freehand config.json: ${formatError(error)}`),
      };
    }
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
    global = false,
  }: ToolHooksForDeletionParams): FreehandHooks {
    // SAFETY: `isDeletable()` returns false, so this `{}` is never written.
    return new FreehandHooks({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      fileContent: "{}",
      validate: false,
      global,
    });
  }
}
