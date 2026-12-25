import { join } from "node:path";

import {
  AMP_DIR,
  AMP_GLOBAL_DIR,
  AMP_PERMISSIONS_PLUGIN_FILE_NAME,
  AMP_SETTINGS_FILE_NAME,
} from "../../constants/amp-paths.js";
import type { AiFileParams, ValidationResult } from "../../types/ai-file.js";
import type { PermissionAction, PermissionsConfig } from "../../types/permissions.js";
import type { ToolFile } from "../../types/tool-file.js";
import { uniq } from "../../utils/array.js";
import { formatError } from "../../utils/error.js";
import { ConsoleLogger, type Logger, warnWithFallback } from "../../utils/logger.js";
import { getOrCreateOwn, lookupOwn } from "../../utils/own-lookup.js";
import { isPrototypePollutionKey } from "../../utils/prototype-pollution.js";
import { isPlainObject } from "../../utils/type-guards.js";
import { parseAmpSettings, resolveAmpSettingsFile } from "../shared/amp-settings.js";
import { applySharedConfigPatch, sharedConfigFileKey } from "../shared/shared-config-gateway.js";
import {
  type OutsideReachingRestriction,
  protectFilesOutsideProject,
  toolsOverlap,
} from "./amp-outside-project.js";
import {
  AMP_SHELL_TOOL_NAMES,
  createAmpPermissionsPluginFile,
  formatEntry,
  isRegexPattern,
} from "./amp-permissions-plugin.js";
import { skipsReservedPermissionName } from "./reserved-permission-name.js";
import { RulesyncPermissions } from "./rulesync-permissions.js";
import { isStricterAction, sortRulesByActionPriority } from "./single-action-collapse.js";
import {
  ToolPermissions,
  type ToolPermissionsAuxiliaryFilesParams,
  type ToolPermissionsFromFileParams,
  type ToolPermissionsFromRulesyncPermissionsParams,
  type ToolPermissionsSettablePaths,
} from "./tool-permissions.js";

/**
 * Amp's `"amp.tools.disable"` setting disables tools by name. It accepts a glob
 * `*` (disable everything) and a `builtin:<tool>` prefix (disable only the
 * builtin of that name). It lives in the shared Amp settings file:
 * `.amp/settings.json` (project) and `~/.config/amp/settings.json` (global).
 *
 * Reference: https://ampcode.com/docs/cli/settings ("amp.tools.disable").
 */
const AMP_TOOLS_DISABLE_KEY = "amp.tools.disable";

/**
 * Amp's `"amp.permissions"` setting was an ordered array of per-tool rules with
 * argument-level matching. Each entry is
 * `{ tool: string, action: "allow" | "reject" | "ask" | "delegate", matches?: { cmd?: string } }`.
 * Tool names support globs (`*`, `mcp__*`); `matches.cmd` is a per-argument
 * glob. Rules are evaluated **first-match-wins**.
 *
 * Amp deprecated it, together with `amp.guardedFiles.allowlist` and
 * `amp.dangerouslyAllowAll: false`, and removed them on 2026-12-04: tool use is
 * now controlled only through a plugin `tool.call` handler. rulesync therefore
 * no longer writes the key (it retracts it on generate) and enforces the same
 * rules through the generated `rulesync-permissions.ts` plugin instead (see
 * `amp-permissions-plugin.ts`). It is still read on import so existing setups
 * can migrate.
 *
 * Reference: https://ampcode.com/docs/tools#permissions and
 * https://ampcode.com/docs/customize/plugins#example-plugin-permissions.
 */
const AMP_PERMISSIONS_KEY = "amp.permissions";

/**
 * Actions rulesync owns and regenerates wholesale in the plugin rules.
 * `delegate` (an import-only legacy action) has no canonical or plugin
 * equivalent, so an authored `delegate` entry is enforced as `ask`.
 */
type AmpManagedAction = "allow" | "reject" | "ask";
type AmpAction = AmpManagedAction | "delegate";

type AmpPermissionEntry = {
  tool: string;
  action: AmpAction;
  matches?: Record<string, unknown>;
  [key: string]: unknown;
};

/**
 * The `amp.guardedFiles.allowlist` array (file globs allowed without
 * confirmation), `amp.dangerouslyAllowAll` boolean (disable all confirmation),
 * and `amp.mcpPermissions` array — sibling settings authored through the `amp`
 * permissions override. Only `amp.mcpPermissions` is still in Amp's settings
 * (https://ampcode.com/docs/cli/settings); the other two were deprecated with
 * `amp.permissions` (see `AMP_PERMISSIONS_KEY`), so rulesync no longer writes
 * them and only reads them on import.
 */
const AMP_GUARDED_FILES_ALLOWLIST_KEY = "amp.guardedFiles.allowlist";
const AMP_DANGEROUSLY_ALLOW_ALL_KEY = "amp.dangerouslyAllowAll";
const AMP_MCP_PERMISSIONS_KEY = "amp.mcpPermissions";

/**
 * The read-only `cmd` string of an entry's `matches`, or `undefined` when the
 * matcher is absent or uses a non-`cmd` key / non-string value.
 */
function ampMatchesCmd(entry: AmpPermissionEntry): string | undefined {
  const cmd = entry.matches?.cmd;
  return typeof cmd === "string" ? cmd : undefined;
}

/**
 * Whether an `amp.permissions` entry is fully expressible in the canonical
 * per-command allow/ask/deny model: a plain `allow`/`ask`/`reject` action with
 * no `context`/`message`/`to` and a matcher that is either absent or exactly a
 * single string `cmd` glob. Everything else (non-`cmd` matchers, regex/array
 * match values, `delegate`, `reject`+`message`, `context`) is routed to the
 * `amp` override verbatim instead of being flattened with loss or dropped. A
 * `/regex/` `cmd` is one of them: as a canonical pattern it would be a literal
 * glob that matches no command, for Amp's own plugin as well.
 */
function isCanonicalAmpEntry(entry: AmpPermissionEntry): boolean {
  if (entry.action === "delegate") return false;
  if (entry.context !== undefined || entry.message !== undefined || entry.to !== undefined) {
    return false;
  }
  const matches = entry.matches;
  if (matches === undefined) return true;
  const keys = Object.keys(matches);
  return (
    keys.length === 0 ||
    (keys.length === 1 && typeof matches.cmd === "string" && !isRegexPattern(matches.cmd))
  );
}

/** Where a regular expression stops being literal text. */
const REGEX_METACHARACTERS = /[.*+?^${}()|[\]\\]/;

/**
 * Literal characters a canonical glob would read as syntax (`*`, `?`, a
 * `[...]` class), or that a translator may (`\`, braces).
 */
const GLOB_SYNTAX_CHARACTERS = /[*?[\]\\{}]/;

/**
 * The character of a regular expression `body` at `index` as plain text a
 * canonical glob can spell (an escaped punctuation character counts), and
 * where the next atom starts. `literal` is `undefined` for a construct, an
 * escape such as `\s`, or a character a glob would read as syntax.
 */
function readRegexLiteral(body: string, index: number): { literal?: string; next: number } {
  const character = body[index] ?? "";
  const escaped = character === "\\" ? body[index + 1] : undefined;
  const next = index + (escaped === undefined ? 1 : 2);
  const literal =
    escaped === undefined
      ? REGEX_METACHARACTERS.test(character)
        ? undefined
        : character
      : /^[^\dA-Za-z]$/.test(escaped)
        ? escaped
        : undefined;
  return literal === undefined || GLOB_SYNTAX_CHARACTERS.test(literal)
    ? { next }
    : { literal, next };
}

/**
 * Whether a regular expression `body` has an alternation: a `|` that is not
 * escaped and not inside a `[...]` class.
 */
function hasAlternation(body: string): boolean {
  let inClass = false;
  for (let index = 0; index < body.length; index += 1) {
    const character = body[index];
    if (character === "\\") {
      index += 1;
    } else if (inClass) {
      inClass = character !== "]";
    } else if (character === "[") {
      inClass = true;
      // A `]` right after `[` or `[^` is a member, not the end of the class.
      if (body[index + 1] === "^") index += 1;
      if (body[index + 1] === "]") index += 1;
    } else if (character === "|") {
      return true;
    }
  }
  return false;
}

/**
 * A canonical glob covering every value an Amp `/regex/` pattern matches, and
 * whether it covers exactly those. The plugin tests the expression anywhere in
 * the value, so the glob starts and ends with `*` unless `^` or `$` pins that
 * end; in between, literal text is kept and `.*` becomes `*` (`/^rm /` is
 * `rm *`, `/rm -rf/` is `*rm -rf*`). At the first construct a glob cannot
 * spell (a class, a quantified atom, `\s`, a group) the glob ends with `*`,
 * covering more than the expression. Alternation pins down no common text, and
 * neither does a glob of nothing but `*`: both are `undefined`, the whole tool.
 */
function regexToCoveringGlob(pattern: string): { glob: string; exact: boolean } | undefined {
  const body = pattern.slice(1, -1);
  if (hasAlternation(body)) return undefined;
  let index = body.startsWith("^") ? 1 : 0;
  let glob = index === 1 ? "" : "*";
  let exact = true;
  let endPinned = false;
  while (index < body.length) {
    const character = body[index] ?? "";
    if (character === "$" && index === body.length - 1) {
      endPinned = true;
      break;
    }
    if (character === "." && body[index + 1] === "*") {
      glob += "*";
      index += body[index + 2] === "?" ? 3 : 2;
      continue;
    }
    const { literal, next } = readRegexLiteral(body, index);
    if (literal === undefined || /^[*+?{]$/.test(body[next] ?? "")) {
      glob += "*";
      exact = false;
      endPinned = true;
      break;
    }
    glob += literal;
    index = next;
  }
  if (!endPinned) glob += "*";
  glob = glob.replace(/\*{2,}/g, "*");
  // Claude Code reads a trailing `:*` as its legacy spelling of ` *`, which
  // would not cover `npm run deploy:prod`; `*` alone covers it.
  if (glob.endsWith(":*")) {
    glob = `${glob.slice(0, -2)}*`;
    exact = false;
  }
  return /^\**$/.test(glob) ? undefined : { glob, exact };
}

/** The most patterns one Amp `path` glob is read as before it counts as the whole tool. */
const MAX_PATH_PATTERNS = 4;

/**
 * Project-relative, gitignore-style patterns covering every file of the
 * project an Amp `path` glob matches, or `undefined` when no pattern narrower
 * than the whole tool does. Amp matches the glob against the whole path a
 * file tool is called with, which is absolute, and its `*` runs across `/`:
 *
 * - an absolute glob (`/etc/*`) is `undefined`: rulesync cannot place it
 *   relative to the project;
 * - a leading `*` stands for the directories above the file: `**` before a
 *   `/` (`*\/.env` is `**\/.env`), else `**\/*` (`*.env` is `**\/*.env`);
 * - a `*` that is a whole segment is `**` (`secrets/*` is `secrets/**`), and
 *   one that opens a segment is `**\/*`; one that closes a segment before a
 *   `/` is `*\/**`;
 * - a `*` inside a segment, or closing the last one, may stay in it or cross
 *   `/`, so it gives one pattern for each (`a*b` is `a*b` and `a*\/**\/*b`);
 * - a character a canonical glob reads as syntax (`?`, `[`, `]`, `\`, a brace)
 *   is `?`, any one character.
 *
 * A glob with no leading `*` is read from the project root; Amp may never
 * match it against an absolute path, so this covers more, not less.
 */
function ampPathGlobToGitignore(glob: string): string[] | undefined {
  if (glob.startsWith("/")) return undefined;
  const parts = glob.replace(/[?[\]\\{}]/g, "?").split(/\*+/);
  if (parts.every((part) => part === "")) return undefined;
  let patterns = [parts[0] ?? ""];
  for (let index = 1; index < parts.length; index += 1) {
    const before = parts[index - 1] ?? "";
    const after = parts[index] ?? "";
    const opens = before === "" || before.endsWith("/");
    const closes = after.startsWith("/") || (index === parts.length - 1 && after === "");
    const choices =
      index === 1 && before === ""
        ? [after.startsWith("/") ? "**" : "**/*"]
        : opens
          ? [closes ? "**" : "**/*"]
          : after.startsWith("/")
            ? ["*/**"]
            : after === ""
              ? ["*", "*/**"]
              : ["*", "*/**/*"];
    patterns = patterns.flatMap((pattern) => choices.map((choice) => pattern + choice + after));
    if (patterns.length > MAX_PATH_PATTERNS) return undefined;
  }
  return uniq(patterns.map((pattern) => pattern.replace(/\*\*(?:\/\*\*)+/g, "**")));
}

/** How a restricting entry's matcher, or one of its patterns, is imported. */
type RestrictionReading = {
  /** The canonical patterns, or `undefined` for the whole tool. */
  patterns?: string[];
  /** Why the patterns cover more calls than the matcher did. */
  widenedBecause: string[];
  /** How each `path` pattern was read as project-relative ones. */
  pathReadings: string[];
  /**
   * Whether a `path` pattern also matches files outside the project, which
   * no project-relative pattern covers: one starting with `*`, `/` or `~`, or
   * one read as the whole tool.
   */
  reachesOutside: boolean;
};

/**
 * The canonical patterns one pattern of a restricting entry's `key` matcher
 * comes to. A `/regex/` is read as the glob that covers it (see
 * {@link regexToCoveringGlob}); a `path` glob as the project-relative
 * patterns that cover the project's files it matches (see
 * {@link ampPathGlobToGitignore}). Amp matches it against the absolute path,
 * so one that starts with `*`, `/` or `~` (a home path, for a tool that
 * expands it) matches files outside the project too,
 * which those patterns do not cover; a regex read as the whole tool is taken
 * to.
 */
function toCanonicalPatterns({
  key,
  pattern,
}: {
  key: string;
  pattern: string;
}): RestrictionReading {
  const quoted = `its "${key}" pattern ${JSON.stringify(pattern)}`;
  let glob = pattern;
  const widenedBecause: string[] = [];
  const reading = { pathReadings: [], reachesOutside: key === "path" };
  if (isRegexPattern(pattern)) {
    const covering = regexToCoveringGlob(pattern);
    if (covering === undefined) {
      return {
        ...reading,
        widenedBecause: [
          `${quoted} is a regular expression no rulesync pattern narrower than the whole tool covers`,
        ],
      };
    }
    glob = covering.glob;
    if (!covering.exact) {
      widenedBecause.push(
        `${quoted} is a regular expression, read as the wider ${JSON.stringify(glob)}`,
      );
    }
  }
  if (key !== "path") return { ...reading, patterns: [glob], widenedBecause };
  // An absolute glob is read as the whole tool below.
  const paths = ampPathGlobToGitignore(glob);
  if (paths === undefined) {
    widenedBecause.push(
      glob.startsWith("/")
        ? `${quoted} names absolute paths, which no rulesync path pattern (relative to the project) can`
        : `${quoted} is a path glob no rulesync path pattern narrower than the whole tool covers`,
    );
    return { ...reading, widenedBecause };
  }
  const reachesOutside = /^[*/~]/.test(glob);
  return {
    patterns: paths,
    widenedBecause,
    pathReadings: [
      `${JSON.stringify(pattern)} as ${paths.map((path) => JSON.stringify(path)).join(", ")}, which ${reachesOutside ? "cover the files of the project it matches but not those outside it (in the home directory, say)" : "cover the files of the project it matches"}`,
    ],
    reachesOutside,
  };
}

/**
 * What a restricting entry's `matches` comes to in canonical patterns:
 * `patterns` is `undefined` for the whole tool, `widenedBecause` says why the
 * result covers more calls than the matcher did, and `reproducedForAmp`
 * whether Amp's own generate would rebuild the matcher's reach from it (a
 * `cmd` glob does; a pattern from a `path` matcher becomes a `cmd` matcher
 * there, which never fires for a file tool).
 *
 * A `cmd` matcher gives its globs, and a `path` matcher (on a file tool) the
 * project-relative patterns covering its globs (see
 * {@link toCanonicalPatterns}). Amp requires every matcher key to match, so
 * the other keys are left out, which covers more. A matcher with no usable
 * patterns, or a regex no glob narrower than the whole tool covers, gives the
 * whole tool, as Amp's plugin does with an unusable matcher.
 */
function restrictionPatterns(matches: unknown): RestrictionReading & { reproducedForAmp: boolean } {
  const none = { pathReadings: [], reachesOutside: false };
  if (matches === undefined) return { ...none, widenedBecause: [], reproducedForAmp: true };
  if (!isPlainObject(matches)) {
    return { ...none, widenedBecause: ['its "matches" is not an object'], reproducedForAmp: false };
  }
  const keys = Object.keys(matches);
  if (keys.length === 0) return { ...none, widenedBecause: [], reproducedForAmp: true };
  const key = keys.includes("cmd") ? "cmd" : keys.includes("path") ? "path" : undefined;
  const widenedBecause: string[] = [];
  const others = keys.filter((other) => other !== key);
  if (others.length > 0) {
    widenedBecause.push(
      `rulesync patterns cannot express its ${others.map((other) => JSON.stringify(other)).join(", ")} matcher`,
    );
  }
  if (key === undefined) return { ...none, widenedBecause, reproducedForAmp: false };
  const value = matches[key];
  const list = typeof value === "string" ? [value] : value;
  if (!Array.isArray(list) || !list.every((pattern) => typeof pattern === "string")) {
    widenedBecause.push(`its "${key}" matcher is not a string or a list of strings`);
    return { ...none, widenedBecause, reproducedForAmp: false };
  }
  if (list.length === 0) {
    widenedBecause.push(
      `its "${key}" matcher is an empty list, which Amp's plugin applies to every call`,
    );
    return { ...none, widenedBecause, reproducedForAmp: false };
  }
  const globs: string[] = [];
  const pathReadings: string[] = [];
  let reachesOutside = false;
  for (const pattern of list) {
    const read = toCanonicalPatterns({ key, pattern });
    widenedBecause.push(...read.widenedBecause);
    reachesOutside ||= read.reachesOutside;
    if (read.patterns === undefined) {
      return { pathReadings, reachesOutside, widenedBecause, reproducedForAmp: false };
    }
    globs.push(...read.patterns);
    pathReadings.push(...read.pathReadings);
  }
  return {
    patterns: uniq(globs),
    widenedBecause,
    pathReadings,
    reachesOutside,
    reproducedForAmp: key === "cmd" && widenedBecause.length === 0,
  };
}

/**
 * The canonical rules a restricting entry the `amp` override keeps verbatim
 * (`reject` with a `message`, `delegate`, a non-`cmd` matcher, a `context`
 * limit, ...) still adds to the shared block, so they enter the same
 * fail-closed merge as the canonical entries. Amp's list is first-match-wins:
 * such an entry may be what kept a later, broader allow off a command, and that
 * allow does reach the shared block, which every other tool reads. `reject`
 * becomes `deny`, and `ask` and `delegate` (which the plugin enforces as `ask`)
 * become `ask`, on each pattern of the entry (see {@link restrictionPatterns}),
 * or on the whole tool when it names none. An `allow` adds nothing: it is left
 * out rather than widened.
 */
function toCanonicalRestriction(entry: AmpPermissionEntry):
  | (Omit<RestrictionReading, "patterns"> & {
      entries: AmpPermissionEntry[];
      reproducedForAmp: boolean;
    })
  | undefined {
  if (entry.action === "allow") return undefined;
  const action: AmpManagedAction = entry.action === "reject" ? "reject" : "ask";
  const { patterns, reproducedForAmp, ...reading } = restrictionPatterns(entry.matches);
  if (entry.context !== undefined) reading.widenedBecause.push('its "context" limit is not kept');
  return {
    ...reading,
    entries:
      patterns === undefined
        ? [{ tool: entry.tool, action }]
        : patterns.map((cmd) => ({ tool: entry.tool, action, matches: { cmd } })),
    reproducedForAmp: reproducedForAmp && entry.context === undefined,
  };
}

/**
 * Amp's own rules for the categories of `tools`, for the `amp.permission`
 * overlay: the canonical entries and disabled tools alone, without the
 * restrictions imported for the other tools. A category the shared block does
 * not carry (a reserved name it skipped) gets none.
 */
function ampOwnCategories({
  tools,
  shared,
  own,
}: {
  tools: ReadonlySet<string>;
  shared: PermissionsConfig["permission"];
  own: PermissionsConfig["permission"];
}): PermissionsConfig["permission"] {
  const overlay: PermissionsConfig["permission"] = {};
  for (const tool of tools) {
    if (!Object.hasOwn(shared, tool)) continue;
    overlay[tool] = lookupOwn({ record: own, key: tool }) ?? {};
  }
  return overlay;
}

function toDisableList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string");
}

/**
 * Read `amp.guardedFiles.allowlist` (an array of file glob strings) from parsed
 * settings, returning `undefined` when the key is absent or not an array so the
 * override omits it.
 */
function extractAmpGuardedAllowlist(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((entry): entry is string => typeof entry === "string");
}

/**
 * Read an `amp.permissions` array from untrusted parsed settings. Only entries
 * whose `tool`/`action` rulesync understands are retained; every other key —
 * including the full `matches` object (so non-`cmd` matchers, regex/array
 * values, `context`, `to`, `message`) — is kept verbatim so it survives a
 * round-trip.
 */
function toPermissionsList(value: unknown): AmpPermissionEntry[] {
  if (!Array.isArray(value)) return [];
  const entries: AmpPermissionEntry[] = [];
  for (const raw of value) {
    if (!isPlainObject(raw)) continue;
    const { tool, action } = raw;
    if (typeof tool !== "string" || typeof action !== "string") continue;
    if (action !== "allow" && action !== "reject" && action !== "ask" && action !== "delegate") {
      continue;
    }
    entries.push({
      ...raw,
      tool,
      action,
      ...(isPlainObject(raw.matches) ? { matches: raw.matches } : {}),
    } as AmpPermissionEntry);
  }
  return entries;
}

/**
 * Permissions generator for Amp (ampcode).
 *
 * Amp controls tool use through two surfaces:
 *
 * - `amp.tools.disable` in the shared settings file — a bare list of tool
 *   names to disable. This can only express "disable the whole tool", which
 *   maps cleanly to a rulesync whole-tool `deny` (`{ "*": "deny" }`).
 * - A plugin `tool.call` handler — the only way left to allow, ask about, or
 *   reject a single call since Amp removed `amp.permissions` (2026-12-04).
 *   rulesync writes the rules as the rulesync-owned `rulesync-permissions.ts`
 *   plugin in `.amp/plugins/` (project) or `~/.config/amp/plugins/` (global),
 *   produced by {@link AmpPermissions.getAuxiliaryFiles}.
 *
 * Export strategy: a whole-tool `deny` (pattern `*`) goes to
 * `amp.tools.disable` and is repeated in the plugin, and every other rule —
 * argument-specific `deny`, and all `allow`/`ask` rules — goes to the plugin
 * in the same fail-closed first-match-wins order rulesync used for
 * `amp.permissions`. A stale `amp.permissions` key is retracted from the
 * settings file.
 *
 * The settings file is shared with the MCP feature (`amp.mcpServers`), so reads
 * and writes merge into the existing JSON rather than overwriting it, and the
 * file is never deleted.
 *
 * Amp shapes with no canonical category are authored and round-tripped through
 * the `amp` permissions override (see `AmpPermissionsOverrideSchema`): extra
 * rules with non-`cmd` matchers or `reject`+`message` (placed before the
 * generated canonical rules within each action class), plus the sibling
 * `amp.mcpPermissions` setting, written only in global mode because Amp
 * ignores it in workspace settings (https://ampcode.com/docs/cli/settings).
 * The deprecated `amp.guardedFiles.allowlist` and `amp.dangerouslyAllowAll`
 * are still imported but no longer written.
 */
export class AmpPermissions extends ToolPermissions {
  constructor(params: AiFileParams) {
    super({
      ...params,
      fileContent: params.fileContent ?? "{}",
    });
  }

  /**
   * The rulesync-owned `rulesync-permissions.ts` plugin that enforces the
   * allow/ask/deny rules through a `tool.call` handler. It is written on every
   * generate, as an empty plugin when there are no rules, so rules dropped from
   * the source are dropped from Amp as well.
   */
  static getAuxiliaryFiles({
    outputRoot,
    config,
    global,
    logger,
  }: ToolPermissionsAuxiliaryFilesParams): ToolFile[] {
    warnPatternsOutsideShell({ config, logger });
    return [
      createAmpPermissionsPluginFile({
        outputRoot,
        entries: buildAmpPluginEntries(config),
        global,
        logger,
      }),
    ];
  }

  static getSettablePaths({
    global = false,
  }: { global?: boolean } = {}): ToolPermissionsSettablePaths {
    return global
      ? { relativeDirPath: AMP_GLOBAL_DIR, relativeFilePath: AMP_SETTINGS_FILE_NAME }
      : { relativeDirPath: AMP_DIR, relativeFilePath: AMP_SETTINGS_FILE_NAME };
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
    global = false,
  }: ToolPermissionsFromFileParams): Promise<AmpPermissions> {
    const basePaths = AmpPermissions.getSettablePaths({ global });
    const jsonDir = join(outputRoot, basePaths.relativeDirPath);
    const { fileContent, relativeFilePath } = await resolveAmpSettingsFile(jsonDir);

    const json = fileContent ? parseAmpSettings({ fileContent }) : {};
    const newJson = {
      ...json,
      [AMP_TOOLS_DISABLE_KEY]: toDisableList(json[AMP_TOOLS_DISABLE_KEY]),
    };

    return new AmpPermissions({
      outputRoot,
      relativeDirPath: basePaths.relativeDirPath,
      relativeFilePath,
      fileContent: JSON.stringify(newJson, null, 2),
      validate,
    });
  }

  static async fromRulesyncPermissions({
    outputRoot = process.cwd(),
    rulesyncPermissions,
    global = false,
    logger,
  }: ToolPermissionsFromRulesyncPermissionsParams): Promise<AmpPermissions> {
    const basePaths = AmpPermissions.getSettablePaths({ global });
    const jsonDir = join(outputRoot, basePaths.relativeDirPath);
    const { fileContent, relativeFilePath } = await resolveAmpSettingsFile(jsonDir);

    const json = fileContent ? parseAmpSettings({ fileContent }) : {};

    const config = rulesyncPermissions.getJson();
    const { disable } = convertRulesyncToAmp(config);
    const override = config.amp;
    const settingsPath = join(basePaths.relativeDirPath, relativeFilePath);

    // Amp removed `amp.permissions` on 2026-12-04; the rules now live in the
    // generated plugin (see `getAuxiliaryFiles`), so the stale key rulesync
    // used to own is retracted.
    if (json[AMP_PERMISSIONS_KEY] !== undefined) {
      warnRetractedAmpPermissions({
        existing: json[AMP_PERMISSIONS_KEY],
        planned: buildAmpPluginEntries(config).map(({ entry }) => entry),
        settingsPath,
        logger,
      });
    }

    const patch: Record<string, unknown> = {
      [AMP_TOOLS_DISABLE_KEY]: disable,
      [AMP_PERMISSIONS_KEY]: undefined,
    };

    applyAmpSiblingSettings({ patch, override, global, settingsPath, logger });

    return new AmpPermissions({
      outputRoot,
      relativeDirPath: basePaths.relativeDirPath,
      relativeFilePath,
      // Keyed by the base settable paths: a resolved `settings.jsonc` twin
      // shares the `settings.json` ownership declaration.
      fileContent: applySharedConfigPatch({
        fileKey: sharedConfigFileKey(basePaths),
        feature: "permissions",
        existingContent: fileContent ?? "",
        patch,
        filePath: join(jsonDir, relativeFilePath),
        logger,
      }),
      validate: true,
    });
  }

  toRulesyncPermissions({ logger }: { logger?: Logger } = {}): RulesyncPermissions {
    return this.toRulesyncPermissionsDefault({
      fileContent: JSON.stringify(this.convertSettings({ logger }).result, null, 2),
    });
  }

  /**
   * The rules the import writes to the shared block that Amp's canonical
   * entries alone do not give: the fail-closed restrictions of the entries
   * the `amp` override keeps, and what `protectFilesOutsideProject` adds.
   */
  override getAddedRestrictions(): Record<string, Record<string, PermissionAction>> {
    const { shared, own } = this.convertSettings({ logger: new ConsoleLogger({ silent: true }) });
    const added: Record<string, Record<string, PermissionAction>> = {};
    for (const [category, rules] of Object.entries(shared)) {
      const ownRules = lookupOwn({ record: own, key: category });
      for (const [pattern, action] of Object.entries(rules)) {
        if (action === "allow" || lookupOwn({ record: ownRules ?? {}, key: pattern }) === action) {
          continue;
        }
        getOrCreateOwn({ record: added, key: category, create: () => ({}) })[pattern] = action;
      }
    }
    return added;
  }

  private convertSettings({ logger }: { logger?: Logger }): {
    result: Record<string, unknown>;
    shared: PermissionsConfig["permission"];
    own: PermissionsConfig["permission"];
  } {
    const json = parseAmpSettings({ fileContent: this.getFileContent() });
    const allPermissions = toPermissionsList(json[AMP_PERMISSIONS_KEY]);

    // Canonical-expressible entries drive the shared `permission` block; the rest
    // (non-`cmd` matchers, `delegate`, `reject`+`message`, `context`) round-trip
    // verbatim through the `amp` override so they are not lost. A restricting
    // one also adds its fail-closed canonical restriction to the shared block
    // (see `toCanonicalRestriction`).
    const canonicalEntries = allPermissions.filter(isCanonicalAmpEntry);
    const overrideEntries = allPermissions.filter((entry) => !isCanonicalAmpEntry(entry));
    // Tools whose restriction Amp's own generate would not rebuild from the
    // shared rule (a widened one would even disable the tool through
    // `amp.tools.disable`): Amp gets its own rules for them in `amp.permission`.
    const ampOwnTools = new Set<string>();
    // Restrictions with a `path` pattern that also matches files outside the
    // project: the project-relative patterns do not keep the other tools from
    // those files, so no allow may reach the tool there either.
    const outsideRestrictions: OutsideReachingRestriction[] = [];
    const restrictions = overrideEntries.flatMap((entry) => {
      const restriction = toCanonicalRestriction(entry);
      if (restriction === undefined) return [];
      if (!restriction.reproducedForAmp) ampOwnTools.add(entry.tool);
      if (restriction.reachesOutside) {
        outsideRestrictions.push({
          tool: entry.tool,
          rules: convertAmpToRulesync({ disable: [], permissions: restriction.entries }).permission[
            entry.tool
          ] ?? { "*": "deny" },
        });
      }
      warnImportedRestriction({ entry, ...restriction, logger });
      return restriction.entries;
    });

    const disable = toDisableList(json[AMP_TOOLS_DISABLE_KEY]);
    const config = convertAmpToRulesync({
      disable,
      permissions: [...restrictions, ...canonicalEntries],
    });
    for (const category of protectFilesOutsideProject({
      permission: config.permission,
      restrictions: outsideRestrictions,
      logger,
    })) {
      ampOwnTools.add(category);
    }

    const ampOverride: Record<string, unknown> = {};
    if (overrideEntries.length > 0) {
      ampOverride.permissions = overrideEntries;
    }
    const own = convertAmpToRulesync({ disable, permissions: canonicalEntries }).permission;
    const ampOwnPermission = ampOwnCategories({
      tools: ampOwnTools,
      shared: config.permission,
      own,
    });
    if (Object.keys(ampOwnPermission).length > 0) {
      ampOverride.permission = ampOwnPermission;
      warnAmpOwnCategories({ categories: Object.keys(ampOwnPermission), logger });
    }
    if (Array.isArray(json[AMP_MCP_PERMISSIONS_KEY])) {
      ampOverride.mcpPermissions = json[AMP_MCP_PERMISSIONS_KEY];
    }
    const allowlist = extractAmpGuardedAllowlist(json[AMP_GUARDED_FILES_ALLOWLIST_KEY]);
    if (allowlist !== undefined) {
      ampOverride.guardedFiles = { allowlist };
    }
    if (typeof json[AMP_DANGEROUSLY_ALLOW_ALL_KEY] === "boolean") {
      ampOverride.dangerouslyAllowAll = json[AMP_DANGEROUSLY_ALLOW_ALL_KEY];
    }

    const result: Record<string, unknown> = { ...config };
    if (Object.keys(ampOverride).length > 0) {
      result.amp = ampOverride;
    }
    return { result, shared: config.permission, own };
  }

  /**
   * Generate removes the legacy `amp.permissions` from the settings file and
   * writes the rules into a plugin that cannot be read back. A file without
   * the list says nothing about the entries kept in the `amp` override or
   * the Amp rules in `amp.permission`, so an import keeps both, except a
   * whole-tool `deny` in `amp.permission` for a tool `amp.tools.disable` no
   * longer lists: generate writes it there, so the tool was enabled in Amp.
   * An entry of the list is a name glob (`*`, `builtin:<tool>`), so the deny
   * is kept while any entry can still match the tool.
   */
  override getOverrideValuesNotRead({
    existingBlock,
  }: {
    existingBlock: Record<string, unknown>;
  }): Record<string, unknown> {
    const json = parseAmpSettings({ fileContent: this.getFileContent() });
    if (Object.hasOwn(json, AMP_PERMISSIONS_KEY)) return {};
    const kept: Record<string, unknown> = {};
    if (Object.hasOwn(existingBlock, "permissions")) kept.permissions = existingBlock.permissions;
    const permission = existingBlock.permission;
    if (isPlainObject(permission)) {
      const disabled = toDisableList(json[AMP_TOOLS_DISABLE_KEY]).map((entry) =>
        entry.replace(/^builtin:/, ""),
      );
      kept.permission = Object.fromEntries(
        Object.entries(permission).map(([tool, rules]) => {
          if (
            !isPlainObject(rules) ||
            rules["*"] !== "deny" ||
            disabled.some((entry) => toolsOverlap(entry, tool))
          ) {
            return [tool, rules];
          }
          const { "*": _enabled, ...rest } = rules;
          return [tool, rest];
        }),
      );
    }
    return kept;
  }

  validate(): ValidationResult {
    try {
      const json = parseAmpSettings({ fileContent: this.fileContent });
      const disable = json[AMP_TOOLS_DISABLE_KEY];
      if (disable !== undefined && !Array.isArray(disable)) {
        return {
          success: false,
          error: new Error(`"${AMP_TOOLS_DISABLE_KEY}" must be a JSON array of strings`),
        };
      }
      const permissions = json[AMP_PERMISSIONS_KEY];
      if (permissions !== undefined && !Array.isArray(permissions)) {
        return {
          success: false,
          error: new Error(`"${AMP_PERMISSIONS_KEY}" must be a JSON array of objects`),
        };
      }
      return { success: true, error: null };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error : new Error(formatError(error)),
      };
    }
  }
}

/**
 * The ordered rule candidates of the generated plugin: the canonical rules
 * (whole-tool denials included) and the entries authored in the `amp`
 * override, each flagged with whether it may use `/regex/` patterns (authored
 * entries only).
 *
 * Whole-tool denials are repeated in the plugin: `amp.tools.disable` only
 * matches Amp's exact tool names, while the plugin also maps a `bash` category
 * onto whichever shell tool the running Amp uses. The merge is fail-closed:
 * every `reject` leads, then `ask`, then `allow`, so an authored `reject`
 * cannot sit behind a generated catch-all `allow` under first-match-wins.
 * Within one action the authored entries come first: there the order decides
 * only which `reject` message is shown, and an import gives a `reject` with a
 * `message` a canonical `deny` as well (see `toCanonicalRestriction`), whose
 * generic message would otherwise hide the authored one. The sort is stable, so
 * authored entries keep author order and generated entries keep their order
 * within each action class.
 */
function buildAmpPluginEntries(
  config: PermissionsConfig,
): Array<{ entry: AmpPermissionEntry; regex: boolean }> {
  const { disable, permissions } = convertRulesyncToAmp(config);
  const generated = sortAmpPermissions([
    ...permissions,
    ...disable.map((tool): AmpPermissionEntry => ({ tool, action: "reject" })),
  ]);
  const authored = config.amp?.permissions ? toPermissionsList(config.amp.permissions) : [];
  // Only entries authored in the `amp` override may use `/regex/` patterns;
  // canonical patterns are always globs.
  const authoredSet = new Set<AmpPermissionEntry>(authored);
  return mergeAmpPermissions([...authored, ...generated]).map((entry) => ({
    entry,
    regex: authoredSet.has(entry),
  }));
}

/**
 * Warn about canonical patterns on a category that is not a shell tool. The
 * pattern becomes a `cmd` matcher, and Amp only has a command line to match
 * for shell calls, so such a rule never fires.
 */
function warnPatternsOutsideShell({
  config,
  logger,
}: {
  config: PermissionsConfig;
  logger?: Logger;
}): void {
  for (const [category, rules] of Object.entries(config.permission)) {
    if (category === "*" || AMP_SHELL_TOOL_NAMES.has(category.toLowerCase())) continue;
    const patterns = Object.keys(rules).filter((pattern) => pattern !== "*");
    if (patterns.length === 0) continue;
    logger?.warn(
      `Amp only matches command patterns against shell commands, so the ${patterns.map((pattern) => JSON.stringify(pattern)).join(", ")} rule(s) of "${category}" never fire. Use "*" for the whole tool, or an entry with a matcher on the tool's own argument (e.g. "path") in the "permissions" list of the "amp" block.`,
    );
  }
}

/**
 * Warn that a restriction imported from the `amp` override covers more than
 * its entry did, so the shared rule can be narrowed by hand, or reads its
 * `path` patterns as project-relative ones.
 */
function warnImportedRestriction({
  entry,
  entries,
  widenedBecause,
  pathReadings,
  logger,
}: {
  entry: AmpPermissionEntry;
  entries: AmpPermissionEntry[];
  widenedBecause: string[];
  pathReadings: string[];
  logger?: Logger;
}): void {
  if (widenedBecause.length === 0 && pathReadings.length === 0) return;
  const first = entries[0];
  if (first === undefined) return;
  const action = first.action === "reject" ? "deny" : first.action;
  const patterns = entries.flatMap((restriction) => {
    const cmd = ampMatchesCmd(restriction);
    return cmd === undefined ? [] : [JSON.stringify(cmd)];
  });
  const scope =
    patterns.length > 0
      ? `${patterns.join(", ")} on "${entry.tool}"`
      : `every "${entry.tool}" call`;
  const widened =
    widenedBecause.length > 0
      ? `, which covers more than the entry did because ${widenedBecause.join(" and ")}`
      : "";
  const paths =
    pathReadings.length > 0
      ? ` Amp matches a "path" pattern against the absolute path, its "*" crossing "/", while the other tools read paths relative to the project, so it reads ${pathReadings.join("; ")}.`
      : "";
  warnWithFallback(
    logger,
    `Amp: the "${AMP_PERMISSIONS_KEY}" entry ${formatEntry(entry)} is imported into the shared "permission" block as "${action}" for ${scope}${widened}.${paths} Amp applied the entry before the allows that follow it, so the other tools get this rule rather than none. Amp itself keeps the entry in the "permissions" list of the "amp" block and its own rules for "${entry.tool}" in "amp.permission", so its behavior does not change. Adjust the shared rule in .rulesync/permissions.jsonc if it is not what you want for the other tools.`,
  );
}

/**
 * Warn that the import gave Amp its own rules for `categories` in
 * `amp.permission`, which the shared block no longer reaches.
 */
function warnAmpOwnCategories({
  categories,
  logger,
}: {
  categories: string[];
  logger?: Logger;
}): void {
  warnWithFallback(
    logger,
    `Amp: the import wrote Amp's own rules for ${categories.map((category) => JSON.stringify(category)).join(", ")} into "amp.permission": Amp's generate would not rebuild what its "${AMP_PERMISSIONS_KEY}" entries did from the shared rules imported for the other tools. Amp keeps those entries and these rules, and while a category is there, changes to the shared category do not reach Amp. Delete it from "amp.permission" to have Amp follow the shared rules again.`,
  );
}

/** Identity of a legacy entry, for telling which ones the plugin reproduces. */
function ampEntryKey(entry: Record<string, unknown>): string {
  return formatEntry([entry.tool, entry.action, entry.matches ?? null, entry.message ?? null]);
}

/**
 * Warn that the stale `amp.permissions` key was removed, naming the entries
 * the plugin will not reproduce (hand-written `delegate` entries, say), so
 * that data is not lost silently.
 */
function warnRetractedAmpPermissions({
  existing,
  planned,
  settingsPath,
  logger,
}: {
  existing: unknown;
  planned: AmpPermissionEntry[];
  settingsPath: string;
  logger?: Logger;
}): void {
  const plannedKeys = new Set(planned.map(ampEntryKey));
  const dropped = (Array.isArray(existing) ? existing : []).filter(
    (entry) => !isPlainObject(entry) || !plannedKeys.has(ampEntryKey(entry)),
  );
  const droppedNote =
    dropped.length > 0
      ? ` These entries are not in .rulesync/permissions and are not reproduced: ${dropped.map(formatEntry).join(", ")}. Add the ones you still need to .rulesync/permissions.jsonc ("permission", or the "permissions" list of the "amp" block).`
      : "";
  logger?.warn(
    `Amp no longer reads "${AMP_PERMISSIONS_KEY}", so rulesync removed it from ${settingsPath}; the rules from .rulesync/permissions are now enforced by the ${AMP_PERMISSIONS_PLUGIN_FILE_NAME} plugin.${droppedNote} See https://ampcode.com/docs/tools#permissions.`,
  );
}

/**
 * Author the sibling settings that have no canonical category onto `patch`.
 * When not authored they are absent from the patch, so existing values
 * survive.
 *
 * Amp ignores `amp.mcpPermissions` in workspace settings
 * (https://ampcode.com/docs/cli/settings), so in project mode it is not written
 * (an existing value is left untouched) and the user is pointed at `--global`.
 *
 * `amp.guardedFiles.allowlist` and `amp.dangerouslyAllowAll` were deprecated
 * with `amp.permissions`, so an authored value is no longer written. An
 * allowlist rulesync wrote from the same authored value is retracted (Amp no
 * longer reads the key); `amp.dangerouslyAllowAll` is left as it is in the
 * file, because `true` is still a user-level setting Amp honours.
 */
function applyAmpSiblingSettings({
  patch,
  override,
  global,
  settingsPath,
  logger,
}: {
  patch: Record<string, unknown>;
  override: PermissionsConfig["amp"];
  global: boolean;
  settingsPath: string;
  logger?: Logger;
}): void {
  const deprecated: string[] = [];
  if (override?.guardedFiles?.allowlist !== undefined) {
    patch[AMP_GUARDED_FILES_ALLOWLIST_KEY] = undefined;
    deprecated.push("guardedFiles");
  }
  if (override?.dangerouslyAllowAll !== undefined) {
    deprecated.push("dangerouslyAllowAll");
  }
  if (deprecated.length > 0) {
    logger?.warn(
      `Amp deprecated its permission rules, so rulesync no longer writes ${deprecated.map((key) => `"amp.${key}"`).join(" or ")} to ${settingsPath}. Remove ${deprecated.map((key) => `"${key}"`).join(" and ")} from the "amp" block of .rulesync/permissions.jsonc and express the rules in "permission" instead; they are enforced by the ${AMP_PERMISSIONS_PLUGIN_FILE_NAME} plugin. See https://ampcode.com/docs/tools#permissions.`,
    );
  }

  if (override?.mcpPermissions === undefined) return;
  if (global) {
    patch[AMP_MCP_PERMISSIONS_KEY] = override.mcpPermissions;
    return;
  }
  logger?.warn(
    `Amp ignores "${AMP_MCP_PERMISSIONS_KEY}" in workspace settings, so rulesync did not write it to ${settingsPath}. Generate with --global to write it to ~/.config/amp/settings.json instead. See https://ampcode.com/docs/cli/settings.`,
  );
}

/**
 * Fail-closed action priority used to order generated plugin rules
 * for the same tool. Because Amp is first-match-wins, a more restrictive action
 * must appear before a more permissive one: `reject` < `ask` < `allow`.
 *
 * The plugin relies on `reject` before `ask` too: a command it cannot read in
 * full counts as a match for every reject and ask rule, so an `ask` that came
 * first would turn the refusal of such a command into a prompt.
 */
const ACTION_PRIORITY: Record<AmpManagedAction, number> = {
  reject: 0,
  ask: 1,
  allow: 2,
};

/**
 * Fail-closed action priority for merging the full plugin rule list
 * (generated + authored). `reject` leads so no `allow` can shadow it under
 * first-match-wins; `delegate` ranks with `ask`, because the plugin enforces it
 * as `ask`. `reject` must stay before `ask` as well (see {@link ACTION_PRIORITY}).
 */
const MERGE_ACTION_PRIORITY: Record<AmpAction, number> = {
  reject: 0,
  ask: 1,
  delegate: 1,
  allow: 2,
};

/**
 * Stable fail-closed merge of generated and authored plugin rules:
 * order by {@link MERGE_ACTION_PRIORITY} only, preserving each source's relative
 * order within an action class. Guarantees an authored `reject` cannot be
 * shadowed by a generated catch-all `allow`.
 */
function mergeAmpPermissions(entries: AmpPermissionEntry[]): AmpPermissionEntry[] {
  const decorated = entries.map((entry, index) => ({ entry, index }));
  decorated.sort((a, b) => {
    const ap = MERGE_ACTION_PRIORITY[a.entry.action] ?? MERGE_ACTION_PRIORITY.allow;
    const bp = MERGE_ACTION_PRIORITY[b.entry.action] ?? MERGE_ACTION_PRIORITY.allow;
    if (ap !== bp) return ap - bp;
    return a.index - b.index;
  });
  return decorated.map((d) => d.entry);
}

/**
 * Convert a rulesync permissions config into Amp's two permission surfaces.
 *
 * For each `(category, pattern, action)` — where the category name IS the Amp
 * tool name:
 * - `deny` + pattern `*` → push `category` onto `amp.tools.disable` (whole-tool
 *   disable).
 * - `deny` + pattern `!== "*"` → plugin rule `{ tool, action: "reject",
 *   matches: { cmd: pattern } }` (argument-specific deny keeps its specificity).
 * - `allow` / `ask` → plugin rule `{ tool, action, matches?: { cmd } }`
 *   (`matches` omitted for the `*` catch-all).
 *
 * Generated plugin rules are ordered deterministically so the
 * first-match-wins evaluation is fail-closed and stable: sorted by `tool`, then
 * by entries WITH `matches.cmd` (more specific) before catch-alls, then by
 * action priority (`reject` < `ask` < `allow`), then by `cmd`.
 *
 * Prototype-pollution-unsafe tool names / cmd patterns (`__proto__`,
 * `constructor`, `prototype`) are skipped defensively — they would otherwise be
 * used as object keys on the import side.
 */
function convertRulesyncToAmp(config: PermissionsConfig): {
  disable: string[];
  permissions: AmpPermissionEntry[];
} {
  const disable: string[] = [];
  const permissions: AmpPermissionEntry[] = [];

  for (const [category, rules] of Object.entries(config.permission)) {
    if (isPrototypePollutionKey(category)) continue;
    for (const [pattern, action] of Object.entries(rules)) {
      if (pattern !== "*" && isPrototypePollutionKey(pattern)) continue;

      if (action === "deny") {
        if (pattern === "*") {
          // Whole-tool disable goes to `amp.tools.disable`.
          disable.push(category);
        } else {
          permissions.push({
            tool: category,
            action: "reject",
            matches: { cmd: pattern },
          });
        }
        continue;
      }

      // allow / ask → plugin rules (omit `matches` for the catch-all).
      const ampAction: AmpManagedAction = action === "allow" ? "allow" : "ask";
      permissions.push({
        tool: category,
        action: ampAction,
        ...(pattern !== "*" ? { matches: { cmd: pattern } } : {}),
      });
    }
  }

  return {
    disable: uniq(disable.toSorted()),
    permissions: sortAmpPermissions(permissions),
  };
}

/**
 * Stable, deterministic ordering for generated plugin rules.
 * Order: fail-closed action priority (`reject` < `ask` < `allow`) FIRST — so the
 * ordering is globally fail-closed even across glob tool names — then specific
 * (has `matches.cmd`) before catch-all, then tool name, then `cmd`.
 */
function sortAmpPermissions(entries: AmpPermissionEntry[]): AmpPermissionEntry[] {
  const decorated = entries.map((entry, index) => ({ entry, index }));
  decorated.sort((a, b) => {
    // Action priority is the PRIMARY key so the ordering is fail-closed
    // *globally*, not just within one tool string. Amp tool names can be globs
    // (`*`, `mcp__*`), so a catch-all `allow` on a glob tool (e.g. `mcp__*`)
    // could otherwise be emitted before — and, under first-match-wins, shadow —
    // a more specific `reject` on a concrete tool (e.g. `mcp__github`). Emitting
    // every `reject` before every `ask` before every `allow` guarantees no
    // allow can shadow a deny regardless of tool-glob matching.
    const ap = ACTION_PRIORITY[a.entry.action as AmpManagedAction] ?? 0;
    const bp = ACTION_PRIORITY[b.entry.action as AmpManagedAction] ?? 0;
    if (ap !== bp) return ap - bp;

    // Within the same action, specific (with `matches.cmd`) before catch-all.
    const aHasCmd = ampMatchesCmd(a.entry) !== undefined ? 0 : 1;
    const bHasCmd = ampMatchesCmd(b.entry) !== undefined ? 0 : 1;
    if (aHasCmd !== bHasCmd) return aHasCmd - bHasCmd;

    const at = a.entry.tool;
    const bt = b.entry.tool;
    if (at !== bt) return at < bt ? -1 : 1;

    const ac = ampMatchesCmd(a.entry) ?? "";
    const bc = ampMatchesCmd(b.entry) ?? "";
    if (ac !== bc) return ac < bc ? -1 : 1;

    return a.index - b.index;
  });
  return decorated.map((d) => d.entry);
}

/**
 * Convert Amp's two permission surfaces back into a rulesync permissions
 * config, merging both sources into one canonical model.
 *
 * - `amp.tools.disable[tool]` → `{ tool: { "*": "deny" } }`.
 * - `amp.permissions` entry `{ tool, action, matches }` →
 *   `{ tool: { (matches?.cmd ?? "*"): mapped } }` where `reject → deny`,
 *   `allow → allow`, `ask → ask`. `delegate` is skipped: a `delegate` entry is
 *   never canonical, and its restriction arrives here as an `ask` (see
 *   `toCanonicalRestriction`).
 *
 * When both sources target the same `(tool, pattern)`, the more restrictive
 * action wins (fail-closed): `deny` > `ask` > `allow`.
 *
 * Tool names and cmd patterns that are prototype-pollution keys are skipped
 * defensively before being used as object keys.
 */
function convertAmpToRulesync({
  disable,
  permissions,
}: {
  disable: string[];
  permissions: AmpPermissionEntry[];
}): PermissionsConfig {
  const permission: Record<string, Record<string, PermissionAction>> = {};

  const assign = (tool: string, pattern: string, action: PermissionAction): void => {
    if (skipsReservedPermissionName({ toolLabel: "Amp", category: tool, pattern })) return;
    const bucket = getOrCreateOwn({ record: permission, key: tool, create: () => ({}) });
    const existing = lookupOwn({ record: bucket, key: pattern });
    if (isStricterAction({ action, existing })) {
      bucket[pattern] = action;
    }
  };

  for (const tool of disable) {
    assign(tool, "*", "deny");
  }

  for (const entry of permissions) {
    if (entry.action === "delegate") continue;
    const pattern = ampMatchesCmd(entry) ?? "*";
    const action: PermissionAction =
      entry.action === "reject" ? "deny" : entry.action === "ask" ? "ask" : "allow";
    assign(entry.tool, pattern, action);
  }

  // The restrictions were added first, for Amp's first-match order. Targets
  // that let the last matching rule win (OpenCode, Kilo, MiMo Code) read the
  // order the other way round, so each category is ordered allow, ask, deny:
  // there every restriction then follows the allows it has to override, and
  // Amp's own generate sorts by action anyway.
  for (const [tool, rules] of Object.entries(permission)) {
    permission[tool] = sortRulesByActionPriority(rules);
  }

  return { permission };
}
