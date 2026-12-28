import {
  ANTIGRAVITY_DIR,
  ANTIGRAVITY_GLOBAL_CONFIG_DIR_PATH,
  ANTIGRAVITY_HOOKS_FILE_NAME,
} from "../../constants/antigravity-paths.js";
import {
  ANTIGRAVITY_HOOK_EVENTS,
  ANTIGRAVITY_TO_CANONICAL_EVENT_NAMES,
  CANONICAL_TO_ANTIGRAVITY_EVENT_NAMES,
} from "../../types/hooks.js";
import { toPosixPath } from "../../utils/file.js";
import { blankBom } from "../../utils/jsonc.js";
import type { Logger } from "../../utils/logger.js";
import { lookupOwn } from "../../utils/own-lookup.js";
import { isPrototypePollutionKey } from "../../utils/prototype-pollution.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";
import { isPlainObject } from "../../utils/type-guards.js";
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
// `Bash` never matches. The hooks docs, which cover the App, the IDE and the
// CLI, list other names for the file tools (`view_file`, `write_to_file`,
// `replace_file_content`). Those did not fire on agy CLI 1.5.1, but the IDE
// may send them, so the file tools are written as a non-capturing group that
// covers both spellings. A group stays one regex unit, so an anchored matcher
// such as `^Read$` still works.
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
  // A redirection's target (`2>/dev/null`, `<input.txt`) is read for the word
  // after the operator, an assignment (`DIR=/opt/hooks`) or an option
  // (`--import=./hook.mjs`) for its value, and a `file:` URL for its path.
  let value = word.replace(/^\d*[<>]+&?/, "").replace(/^[A-Za-z_][A-Za-z0-9_]*=/, "");
  if (value.startsWith("-")) {
    const equals = value.indexOf("=");
    if (equals === -1) {
      return false;
    }
    value = value.slice(equals + 1);
  }
  value = value.replace(/^file:/i, "");
  if (value === "" || value.startsWith("-") || value.startsWith("@")) {
    return false;
  }
  if (/^\.\.?[\\/]/.test(value)) {
    return true;
  }
  if (!/[\\/]/.test(value)) {
    return false;
  }
  return !/^(?:[\\/~$%]|[A-Za-z]:|[A-Za-z][\w+.-]*:)/.test(value);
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

/** Every `command` string in an Antigravity event map, in order. */
function collectAntigravityCommands(eventMap: Record<string, unknown[]>): string[] {
  const commands: string[] = [];
  const addHandler = (handler: unknown): void => {
    if (isPlainObject(handler) && typeof handler.command === "string") {
      commands.push(handler.command);
    }
  };
  for (const entries of Object.values(eventMap)) {
    for (const entry of entries) {
      if (isPlainObject(entry) && Array.isArray(entry.hooks)) {
        entry.hooks.forEach(addHandler);
      } else {
        addHandler(entry);
      }
    }
  }
  return commands;
}

/**
 * Antigravity documents no project-directory variable for hook commands and
 * does not say which directory a hook runs in (its payload `cwd` is "not the
 * hook process's working directory"). agy CLI 1.5.21 was observed running
 * hooks from the directory of `hooks.json` (`.agents/`), so a relative path
 * such as `scripts/check.mjs` is looked up there and the hook fails. rulesync
 * cannot anchor such a path without a documented variable, so it warns once
 * per target on a project-scope generate, naming the commands its heuristic
 * flags. A command that starts with `cd` to a parent, absolute or
 * variable-based directory (`cd .. && node scripts/a.mjs`,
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
      collectAntigravityCommands(eventMap).filter(
        (command) => !overrideCommands.has(command) && commandUsesRelativePath(command),
      ),
    ),
  ];
  if (relative.length === 0) {
    return;
  }
  logger?.warn(
    `Antigravity documents no project-directory variable for hook commands, and agy CLI ` +
      `runs hooks from the directory of the generated hooks.json ("${hooksDirPath}"), so ` +
      `relative paths are resolved against that directory, not the project root, and these ` +
      `hook commands will likely fail: ` +
      `${relative.map((command) => quoteValueForWarning(command)).join(", ")}. Use an ` +
      `absolute path, or a path relative to "${hooksDirPath}" in an "antigravity-cli" / ` +
      `"antigravity-ide" override block, which is not warned about.`,
  );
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
    const config = rulesyncHooks.getJson();
    const eventMap = toAntigravityEventMap(
      canonicalToToolHooks({
        config,
        toolOverrideHooks: config[this.getOverrideKey()]?.hooks,
        converterConfig: ANTIGRAVITY_CONVERTER_CONFIG,
        logger,
      }),
    );
    // Only the project scope is warned about: the directory a global hook
    // (`~/.gemini/config/hooks.json`) runs in has not been observed.
    if (!global) {
      warnRelativeAntigravityCommands({
        eventMap,
        overrideHooks: config[this.getOverrideKey()]?.hooks,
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

  toRulesyncHooks({ logger }: { logger?: Logger } = {}): RulesyncHooks {
    const parsed: unknown = this.parseFileContentOrThrow({
      displayName: "Antigravity",
      parse: (fileContent) => JSON.parse(blankBom(fileContent)),
    });
    const hooks = toolHooksToCanonical({
      hooks: toMatcherGroupEventMap(flattenAntigravityHooks(parsed)),
      converterConfig: ANTIGRAVITY_CONVERTER_CONFIG,
      logger,
    });
    const overrideKey = (this.constructor as typeof AntigravityHooks).getOverrideKey();
    return this.toRulesyncHooksDefault({
      fileContent: JSON.stringify(
        buildImportedHooksConfig({ logger, hooks, overrideKey }),
        null,
        2,
      ),
    });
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
