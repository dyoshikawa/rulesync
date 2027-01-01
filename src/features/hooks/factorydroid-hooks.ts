import { join, posix } from "node:path";

import {
  FACTORYDROID_DIR,
  FACTORYDROID_HOOKS_FILE_NAME,
  FACTORYDROID_LEGACY_HOOKS_DIR_PATH,
  FACTORYDROID_SETTINGS_FILE_NAME,
  FACTORYDROID_SETTINGS_LOCAL_FILE_NAME,
} from "../../constants/factorydroid-paths.js";
import {
  FACTORYDROID_HOOK_EVENTS,
  FACTORYDROID_TO_CANONICAL_EVENT_NAMES,
  CANONICAL_TO_FACTORYDROID_EVENT_NAMES,
} from "../../types/hooks.js";
import type { ToolFile } from "../../types/tool-file.js";
import {
  FACTORYDROID_HOOK_SWITCH_KEYS,
  type FactorydroidHookSwitches,
  holdsOnlyHookSwitches,
  pickFactorydroidHookSwitches,
  readFactorydroidHooksFileSwitches,
  readFactorydroidSettingsHooksDisabled,
} from "../../utils/factorydroid-hook-switches.js";
import { readFactorydroidSettingsWithLocalOverlay } from "../../utils/factorydroid-settings.js";
import { readFileContentOrNull } from "../../utils/file.js";
import { blankBom } from "../../utils/jsonc.js";
import type { Logger } from "../../utils/logger.js";
import { withoutKeys } from "../../utils/object.js";
import { invertRecord } from "../../utils/own-lookup.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";
import { isRecord } from "../../utils/type-guards.js";
import { replaceMatcherNames } from "./hook-matcher-tool-names.js";
import type { RulesyncHooks } from "./rulesync-hooks.js";
import type { ToolHooksConverterConfig } from "./tool-hooks-converter.js";
import {
  buildImportedHooksConfig,
  canonicalToToolHooks,
  toolHooksToCanonical,
} from "./tool-hooks-converter.js";
import {
  ToolHooks,
  type ToolHooksForDeletionParams,
  type ToolHooksFromFileParams,
  type ToolHooksFromRulesyncHooksParams,
  type ToolHooksSettablePaths,
} from "./tool-hooks.js";

/**
 * Droid reads a matcher made only of ASCII letters, digits, `_`, `-`, spaces,
 * `|` and `,` as a list of exact tool names, and any other matcher as a
 * case-sensitive, unanchored JavaScript regex. `"*"` (and an empty matcher)
 * matches everything.
 * https://docs.factory.com/harness/hooks
 */
const FACTORYDROID_EXACT_NAME_LIST_PATTERN = /^[A-Za-z0-9_\- |,]+$/;

/** The canonical events whose matcher selects a tool by name. */
const FACTORYDROID_TOOL_MATCHER_EVENTS: ReadonlySet<string> = new Set([
  "preToolUse",
  "postToolUse",
]);

// The Claude Code names Droid accepts in an exact-name matcher, with the Droid
// tool each stands for. A regex is "tested against the Droid name only", so in
// a regex these names have to be spelled the Droid way.
// https://docs.factory.com/harness/hooks
const CANONICAL_TO_FACTORYDROID_TOOL_NAMES: Readonly<Record<string, string>> = {
  Bash: "Execute",
  Write: "Create",
  WebFetch: "FetchUrl",
  Agent: "Task",
};
const FACTORYDROID_TO_CANONICAL_TOOL_NAMES = invertRecord(CANONICAL_TO_FACTORYDROID_TOOL_NAMES);

// The canonical (Claude Code) MCP prefix `mcp__<server>__`, as a whole name in
// a regex. Like `MATCHER_TOKEN_PATTERN`, a name starts at the beginning, after
// a character that is not a word character, `-` or a backslash, or right after
// an escape such as `\b` (whose letter would otherwise read as part of the
// name). The server part is matched lazily so `mcp__my_server__tool` keeps
// `my_server`.
const CANONICAL_MCP_PREFIX_PATTERN = /(?<=^|[^\w\\-]|\\\w)mcp__([A-Za-z0-9][\w-]*?)__/g;
// A `mcp__` left in a canonical regex once every literal `mcp__<server>__` is
// masked. It is tested on the canonical matcher, not on the translation: a
// server named `mcp` is written as `mcp___`, which this would match as well.
const LEFTOVER_CANONICAL_MCP_PATTERN = /(?<=^|[^\w\\-]|\\\w)mcp__/;
// What a translated `mcp__<server>__` is masked with for that test: a word
// character, so the text after the prefix does not start a name of its own
// (in `mcp__a__mcp__b`, the tool is `mcp__b`).
const CANONICAL_MCP_PREFIX_MASK = "_";
// A Droid regex whose name starts with the canonical `mcp__<server>` and then
// has Droid's `___` separator, as in `mcp__srv___x`: on Droid it selects the
// tools of a server whose own name is `mcp__srv`, and import reads it as
// canonical (server `srv`).
const FACTORYDROID_MCP_PREFIXED_SERVER_PATTERN = /(?<=^|[^\w\\-]|\\\w)mcp__[A-Za-z0-9][\w-]*?___/;
// Droid's MCP prefix `<server>___`, read back into the canonical spelling. A name
// that already starts with the canonical `mcp__<server>` is left alone, so
// `mcp__srv___x` does not become `mcp__mcp__srv__x`; a Droid server named
// `mcp` (`mcp___tool`) still maps back.
// The same lookahead guards the exact-name pattern below, and in both it is a
// deliberate choice: a Droid server whose own name starts with `mcp__` (one
// literally named `mcp__srv`, whose tools Droid lists as `mcp__srv___x`) is
// read as canonical, as server `srv` and tool `_x`. Rulesync cannot address
// such a server in a regex anyway: the canonical prefix is matched
// shortest-first, so `mcp__mcp__srv__x.*` is written as `mcp___srv__x.*`
// (server `mcp`). An exact-name list is written as is, so the `mcp__srv___x`
// that generate writes there is canonical and must stay so.
const FACTORYDROID_MCP_PREFIX_PATTERN = /(?<=^|[^\w\\-]|\\\w)(?!mcp__[^_])([A-Za-z0-9][\w-]*?)___/g;
// One Droid MCP tool name `<server>___<tool>` in an exact-name list.
const FACTORYDROID_MCP_TOOL_NAME_PATTERN = /^(?!mcp__[^_])([A-Za-z0-9][\w-]*?)___(.+)$/;
// An exact name of an MCP server with no tool part, such as `mcp__memory`.
const BARE_MCP_SERVER_NAME_PATTERN = /^mcp__(?!.*__)\S+$/;

function isFactorydroidMatchAll(matcher: string): boolean {
  return matcher === "*" || matcher === "";
}

function isFactorydroidExactNameList(matcher: string): boolean {
  return FACTORYDROID_EXACT_NAME_LIST_PATTERN.test(matcher);
}

/**
 * Rewrite a canonical (Claude Code-shaped) matcher for Droid.
 *
 * An exact-name list is written as is, because Droid aliases the Claude Code
 * names (`Bash`, `Write`, `WebFetch`, `Agent`, `mcp__<server>__<tool>`) in it.
 * A regex is tested against the Droid name only, and since CLI v1.32.0 an MCP
 * tool's Droid name is `<server>___<tool>` ("MCP tool names changed, so a hook
 * matcher must use the name Droid lists for the tool"). A Claude Code-shaped
 * regex such as `mcp__github__.*` or `^Bash$` would therefore never fire: the
 * whole-word Claude Code names are rewritten to the Droid ones and
 * `mcp__<server>__` to Droid's `<server>___`. A name split inside a group
 * (`Web(Fetch|Search)`) is not a whole word and is left as written.
 * https://docs.factory.com/harness/hooks
 * https://docs.factory.com/changelog/release-notes (CLI v1.32.0)
 */
function canonicalToFactorydroidMatcher({
  matcher,
  eventName,
  warn,
}: {
  matcher: string;
  eventName: string;
  warn: (message: string) => void;
}): string {
  if (!FACTORYDROID_TOOL_MATCHER_EVENTS.has(eventName) || isFactorydroidMatchAll(matcher)) {
    return matcher;
  }
  if (isFactorydroidExactNameList(matcher)) {
    const bareServers = matcher
      .split(/[|,]/)
      .map((name) => name.trim())
      .filter((name) => BARE_MCP_SERVER_NAME_PATTERN.test(name));
    if (bareServers.length > 0) {
      warn(
        `Factory Droid reads the "${eventName}" matcher ${quoteValueForWarning(matcher)} as a ` +
          `list of exact tool names, and ` +
          `${bareServers.map((name) => quoteValueForWarning(name)).join(", ")} names an MCP ` +
          `server with no tool part, which matches nothing. Use \`mcp__<server>__<tool>\` for ` +
          `one tool, or a regex such as \`mcp__<server>__.*\` for every tool of the server.`,
      );
    }
    return matcher;
  }
  const translated = replaceMatcherNames(
    matcher.replace(CANONICAL_MCP_PREFIX_PATTERN, (_match, server: string) => `${server}___`),
    CANONICAL_TO_FACTORYDROID_TOOL_NAMES,
  );
  if (
    LEFTOVER_CANONICAL_MCP_PATTERN.test(
      matcher.replace(CANONICAL_MCP_PREFIX_PATTERN, CANONICAL_MCP_PREFIX_MASK),
    )
  ) {
    warn(
      `Factory Droid tests a regex matcher against the Droid name of an MCP tool, ` +
        `\`<server>___<tool>\`, so the "${eventName}" matcher ${quoteValueForWarning(matcher)} ` +
        `has a \`mcp__\` part whose server name is not a literal, so it cannot be translated ` +
        `and is written as-is; it will never match an MCP tool. Spell the server out, as in ` +
        `\`mcp__<server>__.*\`, once per server.`,
    );
  }
  return translated;
}

/** One exact tool name, as Droid spells it, in the canonical spelling. */
function factorydroidToCanonicalToolName(name: string): string {
  const mcp = FACTORYDROID_MCP_TOOL_NAME_PATTERN.exec(name);
  if (mcp) {
    return `mcp__${mcp[1]}__${mcp[2]}`;
  }
  return Object.hasOwn(FACTORYDROID_TO_CANONICAL_TOOL_NAMES, name)
    ? (FACTORYDROID_TO_CANONICAL_TOOL_NAMES[name] ?? name)
    : name;
}

/**
 * Reverse of {@link canonicalToFactorydroidMatcher} for import, on the same
 * tool events: Droid names and `<server>___` prefixes come back in the
 * canonical spelling, so the imported matcher also works on other targets.
 * That holds for an exact-name list too, whose items are mapped one by one;
 * Droid accepts the canonical aliases there, so generating it again still
 * selects the same tools.
 */
function factorydroidToCanonicalMatcher(
  matcher: string,
  { eventName, warn }: { eventName: string; warn?: (message: string) => void },
): string {
  if (!FACTORYDROID_TOOL_MATCHER_EVENTS.has(eventName) || isFactorydroidMatchAll(matcher)) {
    return matcher;
  }
  if (isFactorydroidExactNameList(matcher)) {
    // Each item keeps the spaces around it, so only the names change.
    return matcher.replace(/[^|,]+/g, (item) =>
      item.replace(/\S(?:.*\S)?/, (name) => factorydroidToCanonicalToolName(name)),
    );
  }
  if (FACTORYDROID_MCP_PREFIXED_SERVER_PATTERN.test(matcher)) {
    const regenerated = canonicalToFactorydroidMatcher({ matcher, eventName, warn: () => {} });
    warn?.(
      `Factory Droid tests a regex matcher against the Droid name of an MCP tool, ` +
        `\`<server>___<tool>\`, so the "${eventName}" matcher ${quoteValueForWarning(matcher)} ` +
        `selects the tools of a server whose own name starts with \`mcp__\`. Rulesync reads ` +
        `\`mcp__<server>__\` in a regex as the canonical (Claude Code) prefix and keeps that ` +
        `part as it is, so generating it again for Factory Droid writes ` +
        `${quoteValueForWarning(regenerated)}, which no longer selects that server. If the ` +
        `server is really named that way, list its tools by exact name instead, as in ` +
        `\`mcp__srv___x|mcp__srv___y\`: an exact-name list is written as is.`,
    );
  }
  return replaceMatcherNames(
    matcher.replace(
      FACTORYDROID_MCP_PREFIX_PATTERN,
      (_match, server: string) => `mcp__${server}__`,
    ),
    FACTORYDROID_TO_CANONICAL_TOOL_NAMES,
  );
}

/**
 * Whether a `settings.json` body carries hook declarations, i.e. an object under
 * the `hooks` key — the only place Droid reads them from that file. A body that
 * cannot be parsed or whose root is not an object counts as declaring them, so a
 * malformed settings file still reaches the parser and reports its own error
 * rather than being skipped.
 * A `hooks` object that holds nothing but switches (`hooksDisabled`) declares
 * none, so it does not hide the hooks of the pre-1.0 layout.
 */
function declaresHooksKey(fileContent: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(blankBom(fileContent));
  } catch {
    return true;
  }
  if (!isRecord(parsed)) return true;
  if (!isRecord(parsed["hooks"])) return false;
  return !holdsOnlyHookSwitches(parsed["hooks"]);
}

/**
 * The switches of a parsed hooks file, from the level Droid reads them at in
 * that shape first: the top level of a standalone `hooks.json`, or inside the
 * `hooks` key of `settings.json`.
 */
function readHookSwitches(parsed: Record<string, unknown>): FactorydroidHookSwitches {
  const top = pickFactorydroidHookSwitches(parsed);
  const nested = pickFactorydroidHookSwitches(parsed.hooks);
  const isWrapped = isRecord(parsed.hooks) && !hasFactorydroidEventKey(parsed);
  return isWrapped ? { ...top, ...nested } : { ...nested, ...top };
}

/** The settings with the switches of `hooks.json`, which Droid reads first. */
function withHookSwitches({
  settingsContent,
  switches,
}: {
  settingsContent: string;
  switches: FactorydroidHookSwitches;
}): string {
  let settings: unknown;
  try {
    settings = JSON.parse(blankBom(settingsContent));
  } catch {
    // Reported when the content is imported.
    return settingsContent;
  }
  return isRecord(settings) && isRecord(settings.hooks)
    ? JSON.stringify({ ...settings, hooks: { ...settings.hooks, ...switches } }, null, 2)
    : settingsContent;
}

/**
 * Warn when `settings.json` turns the scope's hooks off while the hooks are
 * imported from another file that does not: the switch stays in effect where
 * it is, but the imported hooks do not say so.
 */
async function warnOnSwitchLeftInSettings({
  outputRoot,
  hooksFileContent,
  logger,
}: {
  outputRoot: string;
  hooksFileContent: string;
  logger?: Logger;
}): Promise<void> {
  const relativePath = join(FACTORYDROID_DIR, FACTORYDROID_SETTINGS_FILE_NAME);
  const settingsContent = await readFileContentOrNull(join(outputRoot, relativePath));
  if (settingsContent === null) return;
  let settings: unknown;
  let hooksFile: unknown;
  try {
    settings = JSON.parse(blankBom(settingsContent));
    hooksFile = JSON.parse(blankBom(hooksFileContent));
  } catch {
    // The feature that reads the file reports it.
    return;
  }
  if (
    !isRecord(settings) ||
    pickFactorydroidHookSwitches(settings.hooks).hooksDisabled !== true ||
    (isRecord(hooksFile) && readHookSwitches(hooksFile).hooksDisabled !== undefined)
  ) {
    return;
  }
  logger?.warn(
    `Factory Droid hooks: ${relativePath} sets "hooksDisabled" to true, so Droid does not run the hooks being imported. The hooks import leaves that switch in the file, where it stays in effect; the permissions import reads it into \`factorydroid.hooksDisabled\`.`,
  );
}

export const FACTORYDROID_CONVERTER_CONFIG: ToolHooksConverterConfig = {
  supportedEvents: FACTORYDROID_HOOK_EVENTS,
  canonicalToToolEventNames: CANONICAL_TO_FACTORYDROID_EVENT_NAMES,
  toolToCanonicalEventNames: FACTORYDROID_TO_CANONICAL_EVENT_NAMES,
  projectDirVar: "$FACTORY_PROJECT_DIR",
  prefixDotRelativeCommandsOnly: true,
  // Droid's hooks reference states "Currently only \"command\" is supported".
  // Filtering prompt-type hooks here (instead of accepting them) surfaces the
  // processor's skipped-type warning rather than writing an inert entry.
  supportedHookTypes: new Set(["command"]),
  // "Additional regex filter for Execute commands. It matches the actual shell
  // command string when Droid has one. Invalid regex values are skipped." It
  // sits next to `matcher` on the group, so it is carried at group level.
  // https://docs.factory.com/harness/hooks
  // It narrows when a hook fires, so hooks that disagree get their own matcher
  // entry rather than inheriting a neighboring hook's filter and going quiet.
  groupPassthroughFields: [
    {
      canonical: "commandRegex",
      tool: "commandRegex",
      valueType: "string",
      subdividesGroup: true,
    },
  ],
  // Droid spells the canonical `failClosed` as a per-hook `onFailure: "block"`:
  // a hook that cannot start, times out, exits with a code other than 0 or 2,
  // or prints JSON that cannot be applied then blocks the event the way exit 2
  // would. `"continue"` is the default, so `false` is omitted. It only blocks on
  // PreToolUse, PostToolUse, UserPromptSubmit and PreCompact; on Stop,
  // SubagentStop and the events that cannot block it has no effect, so a `true`
  // there is dropped with a warning.
  // https://docs.factory.com/harness/hooks#block-when-a-hook-fails
  keywordPassthroughFields: [
    {
      canonical: "failClosed",
      tool: "onFailure",
      trueValue: "block",
      falseValue: "continue",
      events: new Set(["preToolUse", "postToolUse", "beforeSubmitPrompt", "preCompact"]),
    },
  ],
  // "`PreToolUse` only. When this hook rewrites an `Execute` command through
  // `updatedInput`, keep the model's `riskLevel`." Droid spells it the same as
  // the canonical field; a `true` on any other event is dropped with a warning.
  // https://docs.factory.com/harness/hooks
  booleanPassthroughFields: [
    { canonical: "preserveRiskLevel", tool: "preserveRiskLevel", events: new Set(["preToolUse"]) },
  ],
  matcherTranslation: {
    toTool: canonicalToFactorydroidMatcher,
    toCanonical: factorydroidToCanonicalMatcher,
  },
};

/** Droid's nine event names, the keys a standalone `hooks.json` is made of. */
const FACTORYDROID_EVENT_NAMES: ReadonlySet<string> = new Set(
  Object.values(CANONICAL_TO_FACTORYDROID_EVENT_NAMES),
);

/**
 * Whether a parsed hooks file is the standalone shape — keyed directly by event
 * name — rather than the `settings.json` shape that wraps the same map in a
 * `hooks` key.
 */
function hasFactorydroidEventKey(parsed: object): boolean {
  return Object.keys(parsed).some((key) => FACTORYDROID_EVENT_NAMES.has(key));
}

/**
 * The switches to write at the top level of `hooks.json`: the authored ones,
 * then those already in the scope's hooks file. The file is rewritten whole,
 * and a `hooksDisabled` a user set in it must not be lost with it.
 */
async function resolveHookSwitches({
  outputRoot,
  authored,
  logger,
}: {
  outputRoot: string;
  authored: FactorydroidHookSwitches;
  logger?: Logger;
}): Promise<FactorydroidHookSwitches> {
  const { relativePath, switches: existing } = (await readFactorydroidHooksFileSwitches({
    outputRoot,
  })) ?? { relativePath: "", switches: {} };
  if (existing.hooksDisabled === true && authored.hooksDisabled === undefined) {
    logger?.warn(
      `Factory Droid hooks: ${relativePath} sets "hooksDisabled" to true, which Rulesync keeps, so Droid does not run the generated hooks. To run them, set \`factorydroid.hooksDisabled\` to false in .rulesync/hooks.jsonc or turn hooks on in Droid with \`/hooks\`.`,
    );
  }
  if (existing.hooksDisabled === true && authored.hooksDisabled === false) {
    logger?.warn(
      `Factory Droid hooks: \`factorydroid.hooksDisabled\` is false, so the "hooksDisabled": true of ${relativePath} is replaced and Droid runs its hooks again.`,
    );
  }
  const switches: FactorydroidHookSwitches = { ...existing, ...authored };
  await warnOnSettingsHooksDisabled({ outputRoot, inHooksFile: switches.hooksDisabled, logger });
  return switches;
}

/**
 * Warn when a settings file keeps the generated hooks from running. Droid
 * reads `settings.local.json` before `hooks.json`, and `settings.json` after
 * it. The permissions override may have written the latter, and taking it out
 * of the source leaves it in the file.
 */
async function warnOnSettingsHooksDisabled({
  outputRoot,
  inHooksFile,
  logger,
}: {
  outputRoot: string;
  /** The value `hooks.json` is written with. */
  inHooksFile: boolean | undefined;
  logger?: Logger;
}): Promise<void> {
  const { base, local } = await readFactorydroidSettingsHooksDisabled({ outputRoot });
  if (local === true) {
    logger?.warn(
      `Factory Droid hooks: ${join(FACTORYDROID_DIR, FACTORYDROID_SETTINGS_LOCAL_FILE_NAME)} sets "hooksDisabled" to true, so Droid does not run the generated hooks on this machine. To run them, set it to false in that file.`,
    );
  } else if (local === undefined && inHooksFile === undefined && base === true) {
    logger?.warn(
      `Factory Droid hooks: ${join(FACTORYDROID_DIR, FACTORYDROID_SETTINGS_FILE_NAME)} sets "hooksDisabled" to true, so Droid does not run the generated hooks. Rulesync never removes that switch, also when \`factorydroid.hooksDisabled\` is taken out of .rulesync/permissions.jsonc. To run them, set \`factorydroid.hooksDisabled\` to false there and generate the permissions.`,
    );
  }
}

export class FactorydroidHooks extends ToolHooks {
  private readonly keptOnDeletion: boolean;
  private readonly hooksSourcePath: string | undefined;

  constructor({
    keptOnDeletion = false,
    hooksSourcePath,
    ...params
  }: ConstructorParameters<typeof ToolHooks>[0] & {
    keptOnDeletion?: boolean;
    hooksSourcePath?: string;
  }) {
    super(params);
    this.keptOnDeletion = keptOnDeletion;
    this.hooksSourcePath = hooksSourcePath;
  }

  static getSettablePaths(_options: { global?: boolean } = {}): ToolHooksSettablePaths {
    // Factory Droid's primary hooks file is `.factory/hooks.json` (project) and
    // `~/.factory/hooks.json` (global). The home directory is resolved by the
    // harness via outputRoot in global mode. The legacy `.factory/settings.json`
    // `hooks` key is only a read-time fallback (see fromFile).
    // https://docs.factory.com/harness/hooks
    return { relativeDirPath: FACTORYDROID_DIR, relativeFilePath: FACTORYDROID_HOOKS_FILE_NAME };
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
    global = false,
    logger,
  }: ToolHooksFromFileParams): Promise<FactorydroidHooks> {
    const paths = FactorydroidHooks.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    // Prefer the dedicated `.factory/hooks.json`. When it is absent, fall back
    // first to the `.factory/settings.json` `hooks` key — with the scope's
    // `settings.local.json` overlaid, since Droid reads the pair as one — and
    // then to the pre-1.0 `.factory/hooks/hooks.json`. That layout is last
    // because Droid renames it to `hooks.migrated.json` once it has migrated
    // the file, so a copy still sitting there is the least likely to be live.
    // https://docs.factory.com/harness/hooks
    const hooksFileContent = await readFileContentOrNull(filePath);
    // A `hooks.json` with nothing but switches declares no hooks, so Droid runs
    // those of `settings.json` under its switches.
    const hooksFile =
      hooksFileContent === null
        ? undefined
        : await readFactorydroidHooksFileSwitches({ outputRoot });
    const switchesOnly = hooksFile !== undefined && holdsOnlyHookSwitches(hooksFile.hooks);
    let fileContent = switchesOnly ? null : hooksFileContent;
    let hooksSourcePath: string | undefined;
    if (fileContent === null) {
      // Probed quietly: the overlay warns about whatever the machine-local
      // file contributed, and that warning would be a false alarm when the
      // settings turn out to declare no hooks and this content is thrown away.
      // The read is repeated, unmuted, once it is going to be used, so the
      // warning describes something that actually happened. Dropping the logger
      // would not do instead: the warning falls back to the shared logger and
      // would spend the once-per-run token the second read needs.
      const settingsContent = await readFactorydroidSettingsWithLocalOverlay({
        outputRoot,
        relativeDirPath: paths.relativeDirPath,
        baseFileName: FACTORYDROID_SETTINGS_FILE_NAME,
        quiet: true,
      });
      // The settings step is skipped unless the settings actually declare
      // hooks. Testing the file for existence instead would let an unrelated
      // `settings.local.json` — one setting an autonomy level, say — shadow the
      // pre-1.0 layout, because the overlay returns merged content whenever
      // either file of the pair is there.
      if (settingsContent !== null && declaresHooksKey(settingsContent)) {
        fileContent = await readFactorydroidSettingsWithLocalOverlay({
          outputRoot,
          relativeDirPath: paths.relativeDirPath,
          baseFileName: FACTORYDROID_SETTINGS_FILE_NAME,
          logger,
        });
        if (fileContent !== null) {
          hooksSourcePath = posix.join(paths.relativeDirPath, FACTORYDROID_SETTINGS_FILE_NAME);
          if (hooksFile !== undefined) {
            fileContent = withHookSwitches({ settingsContent: fileContent, ...hooksFile });
          }
        }
      }
    }
    // The pre-1.0 file is not read while `hooks.json` exists.
    fileContent ??= hooksFileContent;
    if (fileContent === null) {
      const legacyPath = join(FACTORYDROID_LEGACY_HOOKS_DIR_PATH, FACTORYDROID_HOOKS_FILE_NAME);
      fileContent = await readFileContentOrNull(join(outputRoot, legacyPath));
      if (fileContent !== null) hooksSourcePath = legacyPath;
    }
    if (fileContent !== null) {
      await warnOnSwitchLeftInSettings({ outputRoot, hooksFileContent: fileContent, logger });
    }
    return new FactorydroidHooks({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent: fileContent ?? '{"hooks":{}}',
      validate,
      hooksSourcePath,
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
    logger?: Logger;
  }): Promise<FactorydroidHooks> {
    const paths = FactorydroidHooks.getSettablePaths({ global });
    const config = rulesyncHooks.getJson();
    const factorydroidHooks = canonicalToToolHooks({
      config,
      toolOverrideHooks: config.factorydroid?.hooks,
      converterConfig: FACTORYDROID_CONVERTER_CONFIG,
      logger,
    });
    // A standalone `hooks.json` is keyed directly by event name; the `hooks`
    // wrapper belongs to `settings.json` only. Writing the wrapped shape here
    // left Droid with no known event key at the top level, so no generated hook
    // ever fired. https://docs.factory.com/harness/hooks
    const switches = await resolveHookSwitches({
      outputRoot,
      authored: pickFactorydroidHookSwitches(config.factorydroid),
      logger,
    });
    const fileContent = JSON.stringify({ ...switches, ...factorydroidHooks }, null, 2);
    return new FactorydroidHooks({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent,
      validate,
    });
  }

  override isDeletable(): boolean {
    return !this.keptOnDeletion;
  }

  /**
   * The deletion sweep reaches the hooks file through
   * {@link getDeletableAuxiliaryFiles}, which reads it first.
   */
  static override forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
  }: ToolHooksForDeletionParams): FactorydroidHooks {
    return new FactorydroidHooks({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      fileContent: this.getDeletionFileContent(),
      validate: false,
      keptOnDeletion: true,
    });
  }

  /**
   * The hooks file, unless it turns hooks off: that switch also covers the
   * hooks of `settings.json` and of lower levels, which removing the file
   * would turn back on.
   */
  static override async getDeletableAuxiliaryFiles({
    outputRoot = process.cwd(),
    global = false,
    logger,
  }: {
    outputRoot?: string;
    global?: boolean;
    logger?: Logger;
  }): Promise<ToolFile[]> {
    const paths = this.getSettablePaths({ global });
    const hooksFile = await readFactorydroidHooksFileSwitches({ outputRoot });
    if (
      hooksFile?.relativePath === join(paths.relativeDirPath, paths.relativeFilePath) &&
      hooksFile.switches.hooksDisabled === true
    ) {
      if (!holdsOnlyHookSwitches(hooksFile.hooks)) {
        logger?.warn(
          `Factory Droid hooks: not deleting ${hooksFile.relativePath}, because its "hooksDisabled": true may keep other hooks off. The hooks in it stay in the file, switched off. Delete it by hand if you need neither.`,
        );
      }
      return [];
    }
    return [
      new FactorydroidHooks({
        outputRoot,
        relativeDirPath: paths.relativeDirPath,
        relativeFilePath: paths.relativeFilePath,
        fileContent: this.getDeletionFileContent(),
        validate: false,
      }),
    ];
  }

  toRulesyncHooks({ logger }: { logger?: Logger } = {}): RulesyncHooks {
    const parsed: Record<string, unknown> = this.parseFileContentOrThrow({
      displayName: "Factory Droid",
      sourcePath: this.hooksSourcePath,
      parse: (fileContent) => JSON.parse(blankBom(fileContent)),
    });
    // Both shapes are read: a standalone `hooks.json` keyed by event name, and
    // the `hooks`-wrapped `settings.json` that `fromFile` falls back to. The
    // top level wins when it names an event, so a file carrying an event
    // literally called `hooks` is not mistaken for the wrapped form.
    const eventMap = hasFactorydroidEventKey(parsed) ? parsed : parsed.hooks;
    const switches = readHookSwitches(parsed);
    const hooks = toolHooksToCanonical({
      hooks: isRecord(eventMap) ? withoutKeys(eventMap, FACTORYDROID_HOOK_SWITCH_KEYS) : eventMap,
      converterConfig: FACTORYDROID_CONVERTER_CONFIG,
      logger,
    });
    return this.toRulesyncHooksDefault({
      fileContent: JSON.stringify(
        buildImportedHooksConfig({
          logger,
          hooks,
          overrideKey: "factorydroid",
          ...(Object.keys(switches).length > 0 && { extraOverride: { ...switches } }),
        }),
        null,
        2,
      ),
    });
  }
}
