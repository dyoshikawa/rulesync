import { join } from "node:path";

import {
  ANTIGRAVITY_DIR,
  ANTIGRAVITY_GLOBAL_CONFIG_DIR_PATH,
  ANTIGRAVITY_HOOKS_FILE_NAME,
} from "../../constants/antigravity-paths.js";
import type { ValidationResult } from "../../types/ai-file.js";
import {
  ANTIGRAVITY_HOOK_EVENTS,
  ANTIGRAVITY_TO_CANONICAL_EVENT_NAMES,
  CANONICAL_TO_ANTIGRAVITY_EVENT_NAMES,
  type HookDefinition,
  type HooksConfig,
} from "../../types/hooks.js";
import { ToolFile } from "../../types/tool-file.js";
import {
  directoryExists,
  fileExists,
  readFileContentOrNull,
  toPosixPath,
} from "../../utils/file.js";
import { blankBom } from "../../utils/jsonc.js";
import type { Logger } from "../../utils/logger.js";
import { lookupOwn } from "../../utils/own-lookup.js";
import { isPrototypePollutionKey } from "../../utils/prototype-pollution.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";
import { isPlainObject } from "../../utils/type-guards.js";
import {
  type AdaptedHook,
  ANTIGRAVITY_HOOK_ADAPTER_FILE_NAME,
  ANTIGRAVITY_HOOK_DENY_FILE_CONTENT,
  ANTIGRAVITY_HOOK_DENY_FILE_NAME,
  climbsToParentDirectory,
  generateAntigravityHookAdapter,
  isGeneratedAntigravityHookFile,
  unwrapAntigravityHook,
  wrapAntigravityHook,
} from "./antigravity-hook-adapter.js";
import {
  capitalizedMatcherNames,
  normalizeExactNamesMatcher,
  replaceMatcherNames,
} from "./hook-matcher-tool-names.js";
import type { RulesyncHooks } from "./rulesync-hooks.js";
import type { ToolHooksConverterConfig } from "./tool-hooks-converter.js";
import {
  buildImportedHooksConfig,
  canonicalToToolHooks,
  toolHooksToCanonical,
} from "./tool-hooks-converter.js";
import {
  ToolHooks,
  type ToolHooksFromRulesyncHooksParams,
  type ToolHooksSettablePaths,
} from "./tool-hooks.js";

/**
 * Canonical events whose Antigravity counterparts (`SessionStart`,
 * `PreInvocation`, `PostInvocation`, `Stop`) take no matcher.
 */
const ANTIGRAVITY_NO_MATCHER_EVENTS: ReadonlySet<string> = new Set([
  "sessionStart",
  "preModelInvocation",
  "postModelInvocation",
  "stop",
]);

/**
 * Antigravity event names whose value is a flat list of handlers
 * (`"Stop": [ { "type": "command", "command": "..." } ]`) rather than a list
 * of `{ "matcher", "hooks": [...] }` groups. Antigravity's loader rejects a
 * wrapped group under these events ("command hook must specify 'command'")
 * and then skips the whole `hooks.json`.
 * https://antigravity.google/docs/hooks
 */
const ANTIGRAVITY_FLAT_HANDLER_EVENTS: ReadonlySet<string> = new Set(
  [...ANTIGRAVITY_NO_MATCHER_EVENTS].map(
    (event) => lookupOwn({ record: CANONICAL_TO_ANTIGRAVITY_EVENT_NAMES, key: event }) ?? event,
  ),
);

// Antigravity matches `matcher` as a regex against the tool name in the hook
// payload (`toolCall.name`), and that name is lowercase. Observed on agy CLI
// 1.5.1 (Windows): a PreToolUse hook fires with `write_file`, `edit_file`,
// `read_file`, `run_command` and `search_web`, so a canonical `Edit|Write` or
// `Bash` never matches. The hooks docs list the same names and call
// `view_file`, `write_to_file` and `replace_file_content` retired, but an
// older App or IDE may still send them, so the file tools are written as a
// non-capturing group that covers both spellings. A group stays one regex unit,
// so an anchored matcher such as `^Read$` still works.
// https://antigravity.google/docs/hooks
const CANONICAL_TO_ANTIGRAVITY_TOOL_NAMES: Readonly<Record<string, string>> = {
  Bash: "run_command",
  Read: "(?:read_file|view_file)",
  Write: "(?:write_file|write_to_file)",
  Edit: "(?:edit_file|replace_file_content)",
  WebSearch: "search_web",
};

// Every Antigravity spelling of a translated tool, observed or documented,
// mapped back to its canonical name on import.
const ANTIGRAVITY_TO_CANONICAL_TOOL_NAMES: Readonly<Record<string, string>> = {
  run_command: "Bash",
  read_file: "Read",
  view_file: "Read",
  write_file: "Write",
  write_to_file: "Write",
  edit_file: "Edit",
  replace_file_content: "Edit",
  search_web: "WebSearch",
};

// The alternation groups rulesync writes, mapped back as a whole so a
// round-trip yields `Read` rather than `(?:Read|Read)`.
const ANTIGRAVITY_GROUP_TO_CANONICAL_TOOL_NAMES: ReadonlyArray<readonly [string, string]> =
  Object.entries(CANONICAL_TO_ANTIGRAVITY_TOOL_NAMES)
    .filter(([, name]) => name.startsWith("(?:"))
    .map(([canonical, group]) => [group, canonical] as const);

// Canonical tools left untranslated because the name Antigravity reports for
// them has not been measured, with the name the hooks docs list for each.
const ANTIGRAVITY_DOCUMENTED_TOOL_CANDIDATES: Readonly<Record<string, string>> = {
  Grep: "grep_search",
  Glob: "find_by_name",
  WebFetch: "read_url_content",
  MultiEdit: "multi_replace_file_content",
};

function canonicalToAntigravityMatcher({
  matcher,
  eventName,
  warn,
}: {
  matcher: string;
  eventName: string;
  warn: (message: string) => void;
}): string {
  if (matcher.includes("mcp__")) {
    warn(
      `Antigravity has no tool named like \`mcp__<server>__<tool>\`, so the "${eventName}" ` +
        `matcher ${quoteValueForWarning(matcher)} will likely never match an MCP tool. Antigravity ` +
        `calls one as \`call_mcp_tool\`, or as \`mcp_<server>_<tool>\` when the tool is configured with ` +
        `\`"eager": true\`.`,
    );
  }
  const translated = replaceMatcherNames(
    normalizeExactNamesMatcher(matcher),
    CANONICAL_TO_ANTIGRAVITY_TOOL_NAMES,
  );
  // Antigravity reports lowercase tool names, so a capitalized name left over
  // (`Glob`, `WebFetch`) can never match.
  const unmatched = capitalizedMatcherNames(translated);
  if (unmatched.length > 0) {
    const candidates = unmatched.flatMap((name) => {
      const candidate = lookupOwn({ record: ANTIGRAVITY_DOCUMENTED_TOOL_CANDIDATES, key: name });
      return candidate ? [`\`${candidate}\` for ${quoteValueForWarning(name)}`] : [];
    });
    warn(
      `Antigravity reports lowercase tool names in the hook payload (\`toolCall.name\`), and ` +
        `${unmatched.map((name) => quoteValueForWarning(name)).join(", ")} in the ` +
        `"${eventName}" matcher ${quoteValueForWarning(matcher)} has no verified Antigravity ` +
        `equivalent, so it is written as-is and will likely never match. Use the tool name ` +
        `Antigravity reports instead` +
        (candidates.length > 0
          ? ` (the Antigravity hooks docs list ${candidates.join(", ")}, unverified).`
          : "."),
    );
  }
  return translated;
}

function antigravityToCanonicalMatcher(matcher: string): string {
  const withoutGroups = ANTIGRAVITY_GROUP_TO_CANONICAL_TOOL_NAMES.reduce(
    (current, [group, canonical]) => current.split(group).join(canonical),
    matcher,
  );
  return replaceMatcherNames(withoutGroups, ANTIGRAVITY_TO_CANONICAL_TOOL_NAMES);
}

/**
 * Antigravity uses a Claude-Code-like `hooks.json`. The `PreToolUse` /
 * `PostToolUse` events use the matcher-based group shape, while `SessionStart`,
 * `PreInvocation`, `PostInvocation` and `Stop` are flat handler lists (see
 * {@link toAntigravityEventMap}). `projectDirVar` is empty because Antigravity
 * does not document a project-directory variable for commands.
 */
export const ANTIGRAVITY_CONVERTER_CONFIG: ToolHooksConverterConfig = {
  supportedEvents: ANTIGRAVITY_HOOK_EVENTS,
  canonicalToToolEventNames: CANONICAL_TO_ANTIGRAVITY_EVENT_NAMES,
  toolToCanonicalEventNames: ANTIGRAVITY_TO_CANONICAL_EVENT_NAMES,
  projectDirVar: "",
  noMatcherEvents: ANTIGRAVITY_NO_MATCHER_EVENTS,
  supportedHookTypes: new Set(["command"]),
  matcherTranslation: {
    toTool: canonicalToAntigravityMatcher,
    toCanonical: antigravityToCanonicalMatcher,
  },
};

/**
 * Turn the shared converter's matcher-group output into Antigravity's shape:
 * the matcher-less events get their handlers directly under the event key.
 */
function toAntigravityEventMap(eventMap: Record<string, unknown[]>): Record<string, unknown[]> {
  return Object.fromEntries(
    Object.entries(eventMap).map(([event, entries]) => {
      if (!ANTIGRAVITY_FLAT_HANDLER_EVENTS.has(event)) {
        return [event, entries];
      }
      // A group without a `hooks` array is dropped; the shared converter
      // always emits one, so this cannot happen today.
      const handlers = entries.flatMap((entry) =>
        isPlainObject(entry) && Array.isArray(entry.hooks) ? entry.hooks : [],
      );
      return [event, handlers];
    }),
  );
}

/**
 * Reverse of {@link toAntigravityEventMap} for import: wrap each flat handler
 * of a matcher-less event in a `{ hooks: [...] }` group so the shared converter
 * can read it. An entry that is already a group (`{ hooks: [...] }`, as older
 * rulesync versions wrote) is kept as is.
 */
function toMatcherGroupEventMap(eventMap: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(eventMap).map(([event, entries]) => {
      if (!ANTIGRAVITY_FLAT_HANDLER_EVENTS.has(event) || !Array.isArray(entries)) {
        return [event, entries];
      }
      const groups = entries.map((entry) =>
        isPlainObject(entry) && !("hooks" in entry) ? { hooks: [entry] } : entry,
      );
      return [event, groups];
    }),
  );
}

/**
 * Split a shell command into words, keeping a single- or double-quoted span
 * (`"C:\Program Files\node.exe"`, `'a b/c'`) inside one word with its quotes
 * removed. This is a light tokenizer for the warning below, not a shell parser.
 */
function splitShellWords(command: string): string[] {
  const words: string[] = [];
  let current = "";
  let inWord = false;
  let quote: '"' | "'" | undefined;
  for (const char of command) {
    if (quote !== undefined) {
      if (char === quote) {
        quote = undefined;
      } else {
        current += char;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      inWord = true;
      continue;
    }
    if (/\s/.test(char)) {
      if (inWord) {
        words.push(current);
      }
      current = "";
      inWord = false;
      continue;
    }
    current += char;
    inWord = true;
  }
  if (inWord) {
    words.push(current);
  }
  return words;
}

/**
 * Whether a shell word names a relative file path: `./x`, `../x`, or a word
 * with a path separator that is not absolute, home-relative, variable-based,
 * a Windows drive path, a URL or package specifier (`jsr:@std/x`), or an npm
 * scope (`@scope/pkg`) — e.g. `scripts/check.mjs` or `scripts\check.mjs`. A
 * bare command name (`node`, `npx`) or a bare option (`--verbose`) is not one;
 * an option's value after `=` (`--import=./hook.mjs`) and the path of a
 * `file:` URL (`file:./x.mjs`) are checked like a word. This is a heuristic: a
 * relative file without a separator (`node check.mjs`) or in an option's
 * separate value word is missed, and an argument such as `grep foo/bar` or
 * `--loader=ts-node/esm` is flagged.
 */
function isRelativePathWord(word: string): boolean {
  const value = relativeValueOf(word);
  return value !== undefined && /[\\/]/.test(value);
}

/** The part of a shell word that may name a file, unless it is absolute, a URL or the like. */
function relativeValueOf(word: string): string | undefined {
  // A redirection's target (`2>/dev/null`, `<input.txt`) is read for the word
  // after the operator, an assignment (`DIR=/opt/hooks`) or an option
  // (`--import=./hook.mjs`) for its value, and a `file:` URL for its path.
  let value = word.replace(/^\d*[<>]+&?/, "").replace(/^[A-Za-z_][A-Za-z0-9_]*=/, "");
  if (value.startsWith("-")) {
    const equals = value.indexOf("=");
    if (equals === -1) {
      return undefined;
    }
    value = value.slice(equals + 1);
  }
  value = value.replace(/^file:/i, "");
  if (value === "" || value.startsWith("-") || value.startsWith("@")) {
    return undefined;
  }
  return /^(?:[\\/~$%]|[A-Za-z]:|[A-Za-z][\w+.-]*:)/.test(value) ? undefined : value;
}

/**
 * Whether a hook command looks like it uses a relative path. A command that
 * starts with `cd` to a parent (`..`), absolute, home-relative or
 * variable-based directory moves to a directory of its own choosing first, so
 * the paths after it are not judged against the hooks directory. Any other
 * `cd` target (`cd tools && ./run.sh`) is itself resolved against the hooks
 * directory, so the command is flagged.
 */
function commandUsesRelativePath(command: string): boolean {
  const words = splitShellWords(command);
  if (words[0] === "cd" && words[1] !== undefined) {
    const target = words[1].replace(/;$/, "");
    return !/^(?:\.\.(?:[\\/]|$)|[\\/~$%]|[A-Za-z]:)/.test(target);
  }
  return words.some(isRelativePathWord);
}

/** Every `command` string among an Antigravity event's groups or handlers. */
function commandsOf(entries: unknown[]): string[] {
  return entries
    .flatMap((entry) =>
      isPlainObject(entry) && Array.isArray(entry.hooks) ? entry.hooks : [entry],
    )
    .flatMap((handler: unknown) =>
      isPlainObject(handler) && typeof handler.command === "string" ? [handler.command] : [],
    );
}

/**
 * Every `command` in an Antigravity event map that runs from the directory of
 * `hooks.json`, in order and as authored. Through the adapter, a project hook
 * runs from the project root, unless it names a path through `..`.
 */
function collectHooksDirCommands(eventMap: Record<string, unknown[]>): string[] {
  return Object.values(eventMap)
    .flatMap(commandsOf)
    .flatMap((command) => {
      const adapted = unwrapAntigravityHook(command);
      if (adapted === undefined) return [command];
      return climbsToParentDirectory(adapted)
        ? [[adapted.command, ...(adapted.args ?? [])].join(" ")]
        : [];
    });
}

/**
 * Antigravity documents no project-directory variable for hook commands and
 * runs a hook from the directory of `hooks.json` (`.agents/`), so a relative
 * path such as `scripts/check.mjs` is looked up there. The hook adapter runs
 * the shared commands from the project root instead. This warns, once per
 * target on a project-scope generate, about the commands left that its
 * heuristic flags: those of the events the adapter does not handle, and those
 * that name a path through `..`, which the adapter leaves in `.agents/`. A
 * command that starts with `cd` to a parent, absolute or variable-based
 * directory (`cd .. && node scripts/a.mjs`,
 * `cd "$(git rev-parse --show-toplevel)" && ...`) sets its own working
 * directory, so it is not flagged.
 * https://antigravity.google/docs/hooks
 */
function warnRelativeAntigravityCommands({
  eventMap,
  overrideHooks,
  hooksDirPath,
  logger,
}: {
  eventMap: Record<string, unknown[]>;
  overrideHooks: Record<string, unknown> | undefined;
  hooksDirPath: string;
  logger?: Logger;
}): void {
  // A command from the target's own override block was written for
  // Antigravity, which is where the warning tells the user to put a path
  // relative to the hooks directory, so it is not warned about again.
  const overrideCommands = new Set(
    Object.values(overrideHooks ?? {}).flatMap((definitions) =>
      Array.isArray(definitions)
        ? definitions.flatMap((definition) =>
            isPlainObject(definition) && typeof definition.command === "string"
              ? [definition.command]
              : [],
          )
        : [],
    ),
  );
  const relative = [
    ...new Set(
      collectHooksDirCommands(eventMap).filter(
        (command) => !overrideCommands.has(command) && commandUsesRelativePath(command),
      ),
    ),
  ];
  if (relative.length === 0) {
    return;
  }
  logger?.warn(
    `Antigravity documents no project-directory variable for hook commands and runs hooks ` +
      `from the directory of the generated hooks.json ("${hooksDirPath}"), so the relative ` +
      `paths in these hook commands are resolved against that directory, not the project ` +
      `root, and the hooks will likely fail: ` +
      `${relative.map((command) => quoteValueForWarning(command)).join(", ")}. Use an ` +
      `absolute path, or a path relative to "${hooksDirPath}" in an "antigravity-cli" / ` +
      `"antigravity-ide" override block, which is not warned about.`,
  );
}

/**
 * The shared events whose commands run through the hook adapter: those with a
 * Claude Code event of the same meaning, so there is a payload and a reply
 * format to translate.
 */
const ADAPTED_EVENTS: ReadonlySet<string> = new Set([
  "sessionStart",
  "preToolUse",
  "postToolUse",
  "stop",
]);

/** The longest command line `cmd.exe` takes, less what may be put around it. */
const MAX_WINDOWS_COMMAND_LENGTH = 8000;

/** Antigravity's name of an event whose hooks can run through the adapter. */
function adaptedToolEvent(eventName: string): string | undefined {
  // An override block may name an event either way.
  const canonical =
    lookupOwn({ record: ANTIGRAVITY_TO_CANONICAL_EVENT_NAMES, key: eventName }) ?? eventName;
  return ADAPTED_EVENTS.has(canonical)
    ? lookupOwn({ record: CANONICAL_TO_ANTIGRAVITY_EVENT_NAMES, key: canonical })
    : undefined;
}

/**
 * The hooks config with every shared command of an {@link ADAPTED_EVENTS} event
 * run through the hook adapter. A hook in the target's override block is written
 * for Antigravity and left alone, unless it is an adapter command an import put
 * there: that one is made anew, since it names the scope it was written for.
 */
function withAdaptedHooks({
  config,
  overrideKey,
  projectScope,
}: {
  config: HooksConfig;
  overrideKey: AntigravityOverrideKey;
  projectScope: boolean;
}): HooksConfig {
  const adapt = (
    hooks: HooksConfig["hooks"],
    hookOf: (definition: HookDefinition) => AdaptedHook | undefined,
  ): HooksConfig["hooks"] =>
    Object.fromEntries(
      Object.entries(hooks).map(([eventName, definitions]) => {
        const toolEvent = adaptedToolEvent(eventName);
        if (toolEvent === undefined || !Array.isArray(definitions)) return [eventName, definitions];
        return [
          eventName,
          definitions.map((definition) => {
            const hook = hookOf(definition);
            return hook === undefined
              ? definition
              : { ...definition, ...wrapAntigravityHook({ hook, toolEvent, projectScope }) };
          }),
        ];
      }),
    );
  const override = config[overrideKey];
  return {
    ...config,
    hooks: adapt(config.hooks, ({ type = "command", command, args, timeout, failClosed }) =>
      type === "command" && command?.trim() ? { command, args, timeout, failClosed } : undefined,
    ),
    ...(override?.hooks && {
      [overrideKey]: {
        ...override,
        hooks: adapt(override.hooks, ({ command }) =>
          command === undefined ? undefined : unwrapAntigravityHook(command),
        ),
      },
    }),
  };
}

/**
 * Leave out the hooks with an argument list that do not go through the adapter.
 * Antigravity has no `args`, and the bare command would be another one: `bash`
 * without its script argument runs the payload on stdin as a script.
 */
function withoutNativeArgsHooks({
  config,
  overrideKey,
  logger,
}: {
  config: HooksConfig;
  overrideKey: AntigravityOverrideKey;
  logger?: Logger;
}): HooksConfig {
  const skipped: string[] = [];
  const withoutArgs = (
    hooks: HooksConfig["hooks"],
    isAdapted: (eventName: string) => boolean,
  ): HooksConfig["hooks"] =>
    Object.fromEntries(
      Object.entries(hooks).map(([eventName, definitions]) => [
        eventName,
        isAdapted(eventName) || !Array.isArray(definitions)
          ? definitions
          : definitions.filter((definition) => {
              if (definition.args === undefined) return true;
              if (
                Object.hasOwn(CANONICAL_TO_ANTIGRAVITY_EVENT_NAMES, eventName) ||
                Object.hasOwn(ANTIGRAVITY_TO_CANONICAL_EVENT_NAMES, eventName)
              ) {
                skipped.push(eventName);
              }
              return false;
            }),
      ]),
    );
  const override = config[overrideKey];
  const result: HooksConfig = {
    ...config,
    hooks: withoutArgs(config.hooks, (eventName) => ADAPTED_EVENTS.has(eventName)),
    ...(override?.hooks && {
      [overrideKey]: { ...override, hooks: withoutArgs(override.hooks, () => false) },
    }),
  };
  if (skipped.length > 0) {
    logger?.warn(
      `Skipped hook(s) with "args" on ${[...new Set(skipped)].join(", ")}: Antigravity hooks take ` +
        `no argument list, and only shared ${[...ADAPTED_EVENTS].join(", ")} hooks run through the ` +
        `adapter that passes one on. Write the arguments into "command".`,
    );
  }
  return result;
}

/**
 * Warn about an adapted project hook that names a file found only below the
 * hooks directory: that is where Antigravity runs a native hook, so the path was
 * written for one, but the adapter runs the hook from the project root.
 */
async function warnHooksDirOnlyPaths({
  eventMap,
  outputRoot,
  hooksDirPath,
  overrideKey,
  logger,
}: {
  eventMap: Record<string, unknown[]>;
  outputRoot: string;
  hooksDirPath: string;
  overrideKey: string;
  logger?: Logger;
}): Promise<void> {
  const isFile = async (path: string): Promise<boolean> =>
    (await fileExists(path)) && !(await directoryExists(path));
  const found = new Set<string>();
  for (const command of Object.values(eventMap).flatMap(commandsOf)) {
    const adapted = unwrapAntigravityHook(command);
    if (adapted === undefined || climbsToParentDirectory(adapted)) continue;
    const words =
      adapted.args === undefined
        ? splitShellWords(adapted.command)
        : [adapted.command, ...adapted.args];
    for (const word of words) {
      const path = relativeValueOf(word.replace(/[;&|)]+$/, ""));
      if (
        path !== undefined &&
        (await isFile(join(outputRoot, hooksDirPath, path))) &&
        !(await fileExists(join(outputRoot, path)))
      ) {
        found.add(path);
      }
    }
  }
  if (found.size === 0) return;
  const paths = [...found].map((path) => quoteValueForWarning(path)).join(", ");
  logger?.warn(
    `Shared hooks run from the project root, but ${paths} exists only below ` +
      `"${toPosixPath(hooksDirPath)}", so the hook will fail, and a preToolUse hook that fails ` +
      `blocks the call. Write the path from the project root, or move a hook written for ` +
      `Antigravity to the "${overrideKey}" override block, where it runs as is.`,
  );
}

/** Warn about the shared hooks the adapter cannot make work, or not everywhere. */
function warnUnadaptedAntigravityHooks({
  config,
  eventMap,
  overrideHooks,
  overrideKey,
  logger,
}: {
  config: HooksConfig;
  eventMap: Record<string, unknown[]>;
  overrideHooks: Record<string, unknown> | undefined;
  overrideKey: string;
  logger?: Logger;
}): void {
  const nativeEvents = Object.keys(config.hooks).filter((eventName) => {
    const toolEvent = lookupOwn({ record: CANONICAL_TO_ANTIGRAVITY_EVENT_NAMES, key: eventName });
    return (
      toolEvent !== undefined &&
      !ADAPTED_EVENTS.has(eventName) &&
      Object.hasOwn(eventMap, toolEvent) &&
      !Object.hasOwn(overrideHooks ?? {}, eventName) &&
      !Object.hasOwn(overrideHooks ?? {}, toolEvent)
    );
  });
  if (nativeEvents.length > 0) {
    logger?.warn(
      `Claude Code has no event like ${nativeEvents.join(", ")}, so these hooks get ` +
        `Antigravity's own payload on stdin and Antigravity reads only its own reply format ` +
        `from them. Write them for Antigravity in the "${overrideKey}" override block to ` +
        `silence this warning.`,
    );
  }
  const tooLong = Object.entries(eventMap).flatMap(([event, entries]) =>
    commandsOf(entries).some(
      (command) =>
        command.length > MAX_WINDOWS_COMMAND_LENGTH && unwrapAntigravityHook(command) !== undefined,
    )
      ? [event]
      : [],
  );
  if (tooLong.length > 0) {
    logger?.warn(
      `A ${tooLong.join(", ")} hook command is longer than cmd.exe accepts once it runs ` +
        `through the Rulesync hook adapter, so on Windows the hook does not run and blocks ` +
        `nothing. Move the command into a script file.`,
    );
  }
}

/**
 * {@link ANTIGRAVITY_CONVERTER_CONFIG} for import, where the `args` and
 * `failClosed` the adapter's command line carries are read back. Antigravity
 * has no such fields, so generate does not write them.
 */
const ANTIGRAVITY_IMPORT_CONVERTER_CONFIG: ToolHooksConverterConfig = {
  ...ANTIGRAVITY_CONVERTER_CONFIG,
  booleanPassthroughFields: [{ canonical: "failClosed", tool: "failClosed" }],
  arrayPassthroughFields: [{ canonical: "args", tool: "args" }],
};

/**
 * The handlers of a map of matcher groups, each replaced by what `convert`
 * makes of it, or left out where it returns nothing. `convert` gets the hook an
 * adapter command was made from, when the handler is one.
 */
function mapHandlers(
  eventMap: Record<string, unknown>,
  convert: (params: {
    event: string;
    handler: Record<string, unknown>;
    adapted: AdaptedHook | undefined;
  }) => Record<string, unknown> | undefined,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(eventMap).map(([event, groups]) => [
      event,
      Array.isArray(groups)
        ? groups.flatMap((group: unknown) => {
            if (!isPlainObject(group) || !Array.isArray(group.hooks)) return [group];
            const hooks = group.hooks.flatMap((handler: unknown) => {
              if (!isPlainObject(handler)) return [];
              // Fields Antigravity ignores mean nothing in a file of its own.
              const { failClosed: _failClosed, args: _args, ...rest } = handler;
              const adapted =
                typeof rest.command === "string" ? unwrapAntigravityHook(rest.command) : undefined;
              return convert({ event, handler: rest, adapted }) ?? [];
            });
            return hooks.length > 0 ? [{ ...group, hooks }] : [];
          })
        : groups,
    ]),
  );
}

/** Reverse of {@link withAdaptedHooks} for one handler. */
function restoreHandler({
  handler,
  adapted,
}: {
  handler: Record<string, unknown>;
  adapted: AdaptedHook | undefined;
}): Record<string, unknown> {
  if (adapted === undefined) return handler;
  const { timeout: _timeout, ...rest } = handler;
  return { ...rest, ...adapted };
}

/**
 * Split an imported event map into the hooks that ran through the adapter, which
 * are shared hooks, and those written for Antigravity, which belong in the
 * override block: from the shared block, the next generate would put them
 * behind the adapter. An override replaces the shared hooks of its event, so an
 * event with both kinds is put there whole, its adapter commands as they are.
 */
function splitImportedHooks({
  eventMap,
  forConversion,
}: {
  eventMap: Record<string, unknown>;
  forConversion: boolean;
}): { shared: Record<string, unknown>; native: Record<string, unknown> } {
  const nativeEvents = new Set<string>();
  const shared = mapHandlers(eventMap, ({ event, handler, adapted }) => {
    if (adapted === undefined) nativeEvents.add(event);
    return adapted === undefined && !forConversion
      ? undefined
      : restoreHandler({ handler, adapted });
  });
  const native = mapHandlers(eventMap, ({ event, handler }) =>
    nativeEvents.has(event) ? handler : undefined,
  );
  return { shared, native };
}

/** Tell what an import into the override blocks means for the other targets. */
function warnImportedNativeHooks({
  sharedHooks,
  nativeHooks,
  overrideKeys,
  logger,
}: {
  sharedHooks: HooksConfig["hooks"];
  nativeHooks: HooksConfig["hooks"];
  overrideKeys: readonly AntigravityOverrideKey[];
  logger?: Logger;
}): void {
  const events = Object.keys(nativeHooks);
  if (events.length === 0) return;
  const blocks = `${overrideKeys.map((key) => `"${key}"`).join(" and ")} override block${overrideKeys.length > 1 ? "s" : ""}`;
  const mixed = events.filter((event) => Object.hasOwn(sharedHooks, event));
  logger?.warn(
    `Imported the hooks on ${events.join(", ")} into the ${blocks}, because they are written for ` +
      `Antigravity. Only Antigravity gets them, no other target. To give them to every target, ` +
      `move them to the shared "hooks" block, where they get Claude Code's payload.` +
      (mixed.length > 0
        ? ` For ${mixed.join(", ")}, Antigravity now reads the override only, which also holds ` +
          `the shared hooks as they are now: later edits of the shared event do not reach it.`
        : ""),
  );
}

const ADAPTER_FILE_NAMES = [ANTIGRAVITY_HOOK_ADAPTER_FILE_NAME, ANTIGRAVITY_HOOK_DENY_FILE_NAME];

/** A file the generated `hooks.json` commands need next to it. */
class AntigravityHookAdapterFile extends ToolFile {
  validate(): ValidationResult {
    return { success: true, error: null };
  }
}

/**
 * Antigravity's `hooks.json` is keyed by a named hook whose value holds the
 * per-event map (plus an optional `enabled` flag). rulesync writes a single
 * generated hook under this stable name.
 */
const ANTIGRAVITY_HOOK_NAME = "rulesync";

/**
 * Flatten Antigravity's named-hook wrapper into a single event → matcher-entry
 * map for import. Accepts both the documented named-hook shape
 * (`{ "<name>": { "<Event>": [...], "enabled"?: bool } }`) and a legacy flat
 * shape (`{ "<Event>": [...] }`) so older or hand-written files still import.
 * The per-hook `enabled` flag is ignored. The canonical `enabled` field is a
 * property of a single hook definition, whereas Antigravity's flag gates a whole
 * named group, so the two do not map onto each other.
 */
function flattenAntigravityHooks(parsed: unknown): Record<string, unknown> {
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {};
  }
  const flat: Record<string, unknown[]> = {};
  const addEvent = (event: string, entries: unknown): void => {
    // Skip prototype-pollution keys (e.g. `__proto__`) so a crafted hooks file
    // cannot resolve `flat[event]` to `Object.prototype` (truthy but not
    // iterable), which would crash the spread below, or otherwise walk the
    // prototype chain. `Object.hasOwn` adds defense-in-depth for the lookup.
    if (isPrototypePollutionKey(event) || !Array.isArray(entries)) {
      return;
    }
    const existing = lookupOwn({ record: flat, key: event });
    flat[event] = existing ? [...existing, ...entries] : [...entries];
  };
  for (const [key, value] of Object.entries(parsed)) {
    if (Array.isArray(value)) {
      // Legacy flat shape: the top-level key is the event name itself.
      addEvent(key, value);
    } else if (value !== null && typeof value === "object") {
      // Named-hook wrapper: the top-level key is a hook name; merge its events.
      for (const [innerKey, innerValue] of Object.entries(value)) {
        if (innerKey === "enabled") {
          continue;
        }
        addEvent(innerKey, innerValue);
      }
    }
  }
  return flat;
}

type AntigravityOverrideKey = "antigravity-ide" | "antigravity-cli";

/**
 * Hooks generator for Google Antigravity (both the IDE and the CLI).
 *
 * Antigravity writes a dedicated `hooks.json` keyed by a named hook whose
 * value holds the event map (`{ "<name>": { "<Event>": [...] } }`): matcher
 * groups for the tool events, flat handler lists for the others. Project and global modes share the
 * same shape; only the location differs (`.agents/hooks.json` vs
 * `~/.gemini/config/hooks.json`).
 *
 * The IDE and CLI targets share identical paths, so all logic lives on this
 * base class; the two concrete subclasses differ only in which per-target
 * override key (`antigravity-ide` / `antigravity-cli`) they read from the
 * rulesync hooks config.
 */
class AntigravityHooks extends ToolHooks {
  /** Per-target override key in the rulesync hooks config. */
  protected static getOverrideKey(): AntigravityOverrideKey {
    throw new Error("Please implement this method in the subclass.");
  }

  /**
   * The override blocks an imported native hook goes to: the IDE and the CLI
   * read and write one file, so a hook in only one of the blocks would be gone
   * once the other target generates.
   */
  protected static getImportOverrideKeys(): readonly AntigravityOverrideKey[] {
    return ["antigravity-cli", "antigravity-ide"];
  }

  static getSettablePaths({ global = false }: { global?: boolean } = {}): ToolHooksSettablePaths {
    if (global) {
      // Shared global hooks location for both the IDE and the CLI.
      return {
        relativeDirPath: ANTIGRAVITY_GLOBAL_CONFIG_DIR_PATH,
        relativeFilePath: ANTIGRAVITY_HOOKS_FILE_NAME,
      };
    }
    return { relativeDirPath: ANTIGRAVITY_DIR, relativeFilePath: ANTIGRAVITY_HOOKS_FILE_NAME };
  }

  protected static override getMissingFileContent(): string {
    return "{}";
  }

  protected static override getDeletionFileContent(): string {
    return "{}";
  }

  static async fromRulesyncHooks({
    outputRoot = process.cwd(),
    rulesyncHooks,
    validate = true,
    global = false,
    logger,
  }: ToolHooksFromRulesyncHooksParams & {
    global?: boolean;
    logger?: Logger;
  }): Promise<AntigravityHooks> {
    const paths = this.getSettablePaths({ global });
    // hooks.json is dedicated to hooks, so any existing content is fully
    // replaced; the write happens later in `writeAiFiles`.
    const overrideKey = this.getOverrideKey();
    const config = withoutNativeArgsHooks({ config: rulesyncHooks.getJson(), overrideKey, logger });
    const projectScope = paths.relativeDirPath === ANTIGRAVITY_DIR;
    const overrideHooks = config[overrideKey]?.hooks;
    const adaptedConfig = withAdaptedHooks({ config, overrideKey, projectScope });
    const eventMap = toAntigravityEventMap(
      canonicalToToolHooks({
        config: adaptedConfig,
        toolOverrideHooks: adaptedConfig[overrideKey]?.hooks,
        converterConfig: ANTIGRAVITY_CONVERTER_CONFIG,
        logger,
      }),
    );
    warnUnadaptedAntigravityHooks({ config, eventMap, overrideHooks, overrideKey, logger });
    if (projectScope) {
      await warnHooksDirOnlyPaths({
        eventMap,
        outputRoot,
        hooksDirPath: paths.relativeDirPath,
        overrideKey,
        logger,
      });
    }
    // Only the project scope is warned about: a global hook has no
    // project to be relative to.
    if (!global) {
      warnRelativeAntigravityCommands({
        eventMap,
        overrideHooks,
        hooksDirPath: toPosixPath(paths.relativeDirPath),
        logger,
      });
    }
    // Antigravity expects the event map nested under a named hook
    // (`{ "<name>": { "<Event>": [...] } }`), not flat at the top level.
    const antigravityHooks =
      Object.keys(eventMap).length > 0 ? { [ANTIGRAVITY_HOOK_NAME]: eventMap } : {};
    const fileContent = JSON.stringify(antigravityHooks, null, 2);

    return new this({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent,
      validate,
    });
  }

  /**
   * The hook adapter and its fallback reply, when `hooks.json` runs a command
   * through them. A file of the same name that Rulesync did not write is not
   * replaced; the hooks would then run it instead of the adapter, so generate
   * stops.
   */
  static override async getAuxiliaryFiles({
    toolHooks,
  }: {
    toolHooks?: ToolHooks;
  } = {}): Promise<ToolFile[]> {
    if (
      !(toolHooks instanceof AntigravityHooks) ||
      !toolHooks.getFileContent().includes(ANTIGRAVITY_HOOK_ADAPTER_FILE_NAME)
    ) {
      return [];
    }
    const location = {
      outputRoot: toolHooks.getOutputRoot(),
      relativeDirPath: toolHooks.getRelativeDirPath(),
    };
    for (const relativeFilePath of ADAPTER_FILE_NAMES) {
      const path = join(location.relativeDirPath, relativeFilePath);
      const existing = await readFileContentOrNull(join(location.outputRoot, path));
      if (existing !== null && !isGeneratedAntigravityHookFile(existing)) {
        throw new Error(
          `${toPosixPath(path)} was not generated by rulesync, but the Antigravity hooks need that file name. Move or rename the file, then run generate again.`,
        );
      }
    }
    return [
      new AntigravityHookAdapterFile({
        ...location,
        relativeFilePath: ANTIGRAVITY_HOOK_ADAPTER_FILE_NAME,
        fileContent: generateAntigravityHookAdapter({
          toolNames: ANTIGRAVITY_TO_CANONICAL_TOOL_NAMES,
        }),
      }),
      new AntigravityHookAdapterFile({
        ...location,
        relativeFilePath: ANTIGRAVITY_HOOK_DENY_FILE_NAME,
        fileContent: ANTIGRAVITY_HOOK_DENY_FILE_CONTENT,
      }),
    ];
  }

  static override async getDeletableAuxiliaryFiles({
    outputRoot = process.cwd(),
    global = false,
  }: {
    outputRoot?: string;
    global?: boolean;
  }): Promise<ToolFile[]> {
    const { relativeDirPath } = this.getSettablePaths({ global });
    const files: ToolFile[] = [];
    for (const relativeFilePath of ADAPTER_FILE_NAMES) {
      const existing = await readFileContentOrNull(
        join(outputRoot, relativeDirPath, relativeFilePath),
      );
      if (existing === null || !isGeneratedAntigravityHookFile(existing)) continue;
      files.push(
        new AntigravityHookAdapterFile({
          outputRoot,
          relativeDirPath,
          relativeFilePath,
          fileContent: "",
          validate: false,
        }),
      );
    }
    return files;
  }

  toRulesyncHooks({
    logger,
    forConversion = false,
  }: { logger?: Logger; forConversion?: boolean } = {}): RulesyncHooks {
    const parsed: unknown = this.parseFileContentOrThrow({
      displayName: "Antigravity",
      parse: (fileContent) => JSON.parse(blankBom(fileContent)),
    });
    const { shared, native } = splitImportedHooks({
      eventMap: toMatcherGroupEventMap(flattenAntigravityHooks(parsed)),
      forConversion,
    });
    const nativeHooks = toolHooksToCanonical({
      hooks: native,
      converterConfig: ANTIGRAVITY_IMPORT_CONVERTER_CONFIG,
      // A conversion reads the same hooks for the shared block below.
      ...(!forConversion && { logger }),
    });
    const sharedHooks = toolHooksToCanonical({
      hooks: shared,
      converterConfig: ANTIGRAVITY_IMPORT_CONVERTER_CONFIG,
      logger,
    });
    const ToolClass = this.constructor as typeof AntigravityHooks;
    const overrideKeys = ToolClass.getImportOverrideKeys();
    if (!forConversion) {
      warnImportedNativeHooks({ sharedHooks, nativeHooks, overrideKeys, logger });
    }
    const config = {
      ...buildImportedHooksConfig({
        logger,
        hooks: sharedHooks,
        overrideKey: ToolClass.getOverrideKey(),
      }),
      ...(Object.keys(nativeHooks).length > 0 &&
        Object.fromEntries(overrideKeys.map((key) => [key, { hooks: nativeHooks }]))),
    };
    return this.toRulesyncHooksDefault({ fileContent: JSON.stringify(config, null, 2) });
  }
}

/** Antigravity IDE hooks (`antigravity-ide` target). */
export class AntigravityIdeHooks extends AntigravityHooks {
  protected static override getOverrideKey(): AntigravityOverrideKey {
    return "antigravity-ide";
  }
}

/** Antigravity CLI hooks (`antigravity-cli` target). */
export class AntigravityCliHooks extends AntigravityHooks {
  protected static override getOverrideKey(): AntigravityOverrideKey {
    return "antigravity-cli";
  }
}
