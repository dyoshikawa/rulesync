import { join } from "node:path";

import {
  COPILOT_DIR,
  COPILOT_HOOKS_DIR_PATH,
  COPILOT_HOOKS_FILE_NAME,
  COPILOTCLI_HOOKS_DIR_PATH,
  COPILOTCLI_HOOKS_FILE_NAME,
  COPILOTCLI_PROJECT_SETTINGS_DIR_PATH,
  COPILOTCLI_SETTINGS_FILE_NAME,
} from "../../constants/copilot-paths.js";
import type { SharedWritePath } from "../../lib/shared-file-derive.js";
import type { AiFileParams, ValidationResult } from "../../types/ai-file.js";
import type { HooksConfig } from "../../types/hooks.js";
import {
  CANONICAL_TO_COPILOTCLI_EVENT_NAMES,
  COPILOTCLI_HOOK_EVENTS,
  COPILOTCLI_MATCHER_HOOK_EVENTS,
  COPILOTCLI_TO_CANONICAL_EVENT_NAMES,
  HookDefinitionSchema,
} from "../../types/hooks.js";
import { ToolFile } from "../../types/tool-file.js";
import { readFileContentOrNull } from "../../utils/file.js";
import { blankBom } from "../../utils/jsonc.js";
import type { Logger } from "../../utils/logger.js";
import { compact } from "../../utils/object.js";
import { lookupOwn } from "../../utils/own-lookup.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";
import * as v from "../../utils/valibot.js";
import {
  applySharedConfigPatch,
  parseSharedConfig,
  sharedConfigFileKey,
} from "../shared/shared-config-gateway.js";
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
 * GitHub Copilot CLI hooks.
 *
 * Reference: https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/use-hooks
 *
 * The Copilot CLI documents a wider event surface than the shared cloud-agent
 * format, so `copilotcli` uses its own {@link COPILOTCLI_HOOK_EVENTS} set
 * (`sessionStart`, `sessionEnd`, `userPromptSubmitted`, `preToolUse`,
 * `postToolUse`, `postToolUseFailure`, `agentStop`, `subagentStart`,
 * `subagentStop`, `errorOccurred`, `preCompact`, `permissionRequest`,
 * `notification`, `userPromptTransformed`, `preMcpToolCall`). Each entry
 * supports three hook types:
 *
 * - `command` — the `bash` / `powershell` command-field shape with optional
 *   `timeoutSec`, plus optional `cwd` / `env`. Upstream also accepts the
 *   portable `command` field (copied to both shells when neither is present)
 *   and `timeout` as an alias for `timeoutSec`; rulesync reads both on import.
 *   On generate the canonical `shell` selector picks `bash` or `powershell`,
 *   and without it the portable `command` field is written — so the generated
 *   file does not depend on the machine rulesync ran on.
 * - `prompt` — a `prompt` string (Copilot CLI only honors prompt hooks on
 *   `sessionStart`, so prompt hooks on other events are skipped).
 * - `http` — `url` / `headers` / `allowedEnvVars` with optional `timeoutSec`.
 *
 * Path conventions used by rulesync:
 *
 * - **Project scope**: `<project>/.github/hooks/copilotcli-hooks.json` — the
 *   Copilot CLI doc explicitly states the filename inside `.github/hooks/` is
 *   user-chosen ("Create a new hooks.json file with the name of your choice
 *   in the `.github/hooks/` folder"), so rulesync uses a CLI-specific name to
 *   avoid colliding with the cloud-agent generator (`copilot-hooks.json`)
 *   when both `copilot` and `copilotcli` targets are enabled. The Copilot
 *   CLI doc also notes that "for GitHub Copilot CLI, hooks are loaded from
 *   your current working directory", which means a project-scoped file
 *   under `.github/hooks/` is picked up automatically when the CLI is
 *   invoked from the project root.
 *
 * - **Global scope**: `~/.copilot/hooks/copilot-hooks.json` — the directory is
 *   the documented user-level hooks location ("`*.json` files in the
 *   user-level hooks directory. By default this is `~/.copilot/hooks/` on
 *   macOS and Linux, or `%USERPROFILE%\.copilot\hooks\` on Windows"). Every
 *   `*.json` in it is loaded, so the filename remains rulesync's choice, as it
 *   is for project scope. `COPILOT_HOME` relocates the directory upstream
 *   (`$COPILOT_HOME/hooks/`); rulesync does not read that variable yet.
 *
 * Hook entries on the six matcher-aware events (see
 * {@link COPILOTCLI_MATCHER_EVENTS}) may carry an optional `matcher` regex; it
 * is emitted on those events and dropped (with a warning) on any other event,
 * which never honors matchers.
 * Reference: https://docs.github.com/en/copilot/reference/hooks-reference
 *
 * The output JSON schema and platform-specific `bash` / `powershell` command
 * field selection match `copilot-hooks.ts`, but the event surface diverges (the
 * cloud agent uses the narrower `COPILOT_HOOK_EVENTS` set).
 */
/**
 * Canonical events whose Copilot CLI hook entries honor an optional `matcher`
 * field (a regex compiled as `^(?:PATTERN)$`). The hooks reference filters each
 * on a different field: the tool name for `preToolUse` / `postToolUse` /
 * `permissionRequest`, `notification_type`, the `preCompact` trigger
 * (`manual` | `auto`) and the `subagentStart` agent name.
 * See {@link COPILOTCLI_MATCHER_HOOK_EVENTS}.
 */
const COPILOTCLI_MATCHER_EVENTS: ReadonlySet<string> = new Set(COPILOTCLI_MATCHER_HOOK_EVENTS);

/** Human-readable list of the matcher-aware events, for the drop warning. */
const COPILOTCLI_MATCHER_EVENTS_LABEL = [...COPILOTCLI_MATCHER_EVENTS].join("/");

const CopilotCliHookEntrySchema = v.looseObject({
  // `type` defaults to "command" so hand-edited entries omitting the field
  // import successfully — this matches the most common case and avoids
  // silently dropping otherwise-valid entries.
  type: v.optional(v.string(), "command"),
  // Optional matcher honored on the events in COPILOTCLI_MATCHER_EVENTS.
  matcher: v.optional(v.string()),
  bash: v.optional(v.string()),
  powershell: v.optional(v.string()),
  // Cross-platform fallback: upstream copies it to both `bash` and
  // `powershell` when those fields are absent. Generate writes it whenever the
  // canonical `shell` selector is unset (see `resolveExportCommandPart`), and
  // writes the shell-specific field otherwise.
  command: v.optional(v.string()),
  // CLI-only shell-free form: `exec` names an executable that is spawned
  // directly, `args` its argv. The docs say not to combine `exec` with
  // `bash`/`powershell`/`command`, and the same canonical definition uses
  // `command` + `args` (the exec form AugmentCode and Claude Code share).
  // https://docs.github.com/en/copilot/reference/hooks-reference
  exec: v.optional(v.string()),
  args: v.optional(v.array(v.string())),
  prompt: v.optional(v.string()),
  url: v.optional(v.string()),
  headers: v.optional(v.record(v.string(), v.string())),
  allowedEnvVars: v.optional(v.array(v.string())),
  cwd: v.optional(v.string()),
  env: v.optional(v.record(v.string(), v.string())),
  timeoutSec: v.optional(v.number()),
  // Alias for `timeoutSec`, used only when `timeoutSec` is absent.
  timeout: v.optional(v.number()),
});

type CopilotCliHookEntry = v.InferOutput<typeof CopilotCliHookEntrySchema>;

/** Filter the shared config hooks down to events the Copilot CLI supports. */
function filterSupportedCopilotCliHooks(hooks: HooksConfig["hooks"]): HooksConfig["hooks"] {
  const supported: Set<string> = new Set(COPILOTCLI_HOOK_EVENTS);
  const sharedConfigHooks: HooksConfig["hooks"] = {};
  for (const [event, defs] of Object.entries(hooks)) {
    if (supported.has(event)) {
      sharedConfigHooks[event] = defs;
    }
  }
  return sharedConfigHooks;
}

/** The `/` and `-` choices a matcher may spell: `[-/]`, `(/|-)`, `(?:-|/)`. */
const EITHER_SEPARATOR_PATTERN =
  /\[(?=[^\]]*\/)(?=[^\]]*-)(?!\^)[^\]]*\]|\((?:\?:)?(?:\\?\/\|-|-\|\\?\/)\)/g;

/** A group without another group in it, and what it holds after `?:`, `?!` or the like. */
const INNERMOST_GROUP_PATTERN = /\((?:\?(?:<[=!]|[:=!]))?([^()]*)\)/;

/**
 * Whether a `permissionRequest` matcher names an MCP tool only as
 * `server/tool`. Copilot CLI up to v1.0.129 names it that way on this event;
 * the v1.0.130 pre-releases use `server-tool`, as the tool-use events do. No
 * built-in tool name has a `/`. An alternative that also appears with `-` in
 * place of `/`, or that accepts either character, works on both versions. The
 * alternatives of a group are compared within the group, innermost first, so
 * that `(github/x|github-x)` counts as naming both.
 * @see https://github.com/github/copilot-cli/releases/tag/v1.0.130-0
 */
function matchesOnlySlashMcpNames(matcher: string): boolean {
  const namesOnlySlash = (text: string): boolean => {
    const alternatives = text.split("|").map((alternative) => alternative.trim());
    return alternatives.some(
      (alternative) =>
        alternative.includes("/") && !alternatives.includes(alternative.replaceAll("/", "-")),
    );
  };
  let rest = matcher.replace(EITHER_SEPARATOR_PATTERN, "").replaceAll("\\/", "/");
  for (;;) {
    const group = INNERMOST_GROUP_PATTERN.exec(rest);
    if (group === null) return namesOnlySlash(rest);
    const [text, body = ""] = group;
    if (namesOnlySlash(body)) return true;
    // Kept as a plain marker, so alternatives around it still compare by it.
    const marker = `<${body.replaceAll("|", ",").replaceAll("/", "-")}>`;
    rest = `${rest.slice(0, group.index)}${marker}${rest.slice(group.index + text.length)}`;
  }
}

/**
 * Resolve the `matcher` part for an exported entry. Copilot CLI honors `matcher`
 * only on the events listed in {@link COPILOTCLI_MATCHER_EVENTS}; on any other
 * event a matcher would be silently dropped by the CLI, so we drop it here with
 * a warning rather than emitting a dead field.
 */
function resolveExportMatcherPart({
  matcher,
  matcherSupported,
  eventName,
  logger,
}: {
  matcher: string | null | undefined;
  matcherSupported: boolean;
  eventName: string;
  logger?: Logger;
}): { matcher?: string } {
  if (matcher === undefined || matcher === null || matcher === "") {
    return {};
  }
  if (matcherSupported) {
    if (eventName === "permissionRequest" && matchesOnlySlashMcpNames(matcher)) {
      logger?.warn(
        `The Copilot CLI 'permissionRequest' matcher ${quoteValueForWarning(matcher)} names an MCP tool as \`server/tool\`. Copilot CLI 1.0.130 (in pre-release) names it \`server-tool\` on this event, so the hook will no longer run there, and one that denies the tool will stop denying it. The matcher is written as it is. Use \`[-/]\` for the separator, as in \`github[-/]create_issue\`, to match on both versions, and check that the hook's script accepts both names.`,
      );
    }
    return { matcher: joinUnmatchableNameList({ matcher, eventName }) };
  }
  logger?.warn(
    `Copilot CLI hook matchers are only honored on ${COPILOTCLI_MATCHER_EVENTS_LABEL}; dropping matcher "${matcher}" on '${eventName}'.`,
  );
  return {};
}

/**
 * Pick the command fields of an exported `command` entry.
 *
 * A canonical `args` list (an empty one counts) selects the CLI's shell-free
 * form: `command` becomes `exec` and the list is written as `args`, so the
 * executable is spawned directly. The `shell` selector is meaningless there
 * and is dropped with a warning. Otherwise the canonical `shell` selector
 * picks the shell-specific field; without it the portable `command` field is
 * written, which upstream copies to both `bash` and `powershell`. Keying off
 * `shell` rather than `process.platform` keeps the generated file identical
 * on every machine.
 */
function resolveExportCommandPart({
  def,
  eventName,
  logger,
}: {
  def: HooksConfig["hooks"][string][number];
  eventName: string;
  logger?: Logger;
}): Record<string, unknown> {
  if (Array.isArray(def.args)) {
    if (def.shell !== undefined) {
      logger?.warn(
        `Copilot CLI runs an \`exec\` hook without a shell; dropping shell "${def.shell}" on '${eventName}'.`,
      );
    }
    return compact({ exec: def.command, args: def.args, env: def.env });
  }
  const commandField = def.shell ?? "command";
  return compact({ [commandField]: def.command, env: def.env });
}

/**
 * Build the exported entries for a single canonical event. Returns an empty
 * array when no entries are emitted (e.g. all prompt hooks were skipped).
 */
function buildCopilotCliEntriesForEvent({
  eventName,
  definitions,
  canonicalSchemaKeys,
  logger,
}: {
  eventName: string;
  definitions: HooksConfig["hooks"][string];
  canonicalSchemaKeys: string[];
  logger?: Logger;
}): CopilotCliHookEntry[] {
  const matcherSupported = COPILOTCLI_MATCHER_EVENTS.has(eventName);
  const entries: CopilotCliHookEntry[] = [];
  for (const def of definitions) {
    const hookType = def.type ?? "command";
    const timeout = def.timeout;
    const timeoutPart = timeout !== undefined && timeout !== null ? { timeoutSec: timeout } : {};
    const matcherPart = resolveExportMatcherPart({
      matcher: def.matcher,
      matcherSupported,
      eventName,
      logger,
    });
    // Non-canonical fields (cwd, env, url, headers, allowedEnvVars, ...) pass
    // through verbatim.
    const rest = Object.fromEntries(
      Object.entries(def).filter(([k]) => !canonicalSchemaKeys.includes(k)),
    );

    if (hookType === "prompt") {
      // Copilot CLI only honors prompt hooks on sessionStart.
      if (eventName !== "sessionStart") {
        logger?.warn(
          `Copilot CLI prompt hooks are only supported on sessionStart; skipping a prompt hook on '${eventName}'.`,
        );
        continue;
      }
      if (def.prompt === undefined || def.prompt === null) continue;
      entries.push({ type: "prompt", prompt: def.prompt, ...rest });
    } else if (hookType === "http") {
      // `url`, `headers`, and `allowedEnvVars` are canonical fields Copilot CLI
      // supports natively on http hooks, so emit them explicitly rather than via
      // the non-canonical passthrough.
      entries.push({
        type: "http",
        ...matcherPart,
        ...compact({
          url: def.url,
          headers: def.headers,
          allowedEnvVars: def.allowedEnvVars,
        }),
        ...timeoutPart,
        ...rest,
      });
    } else if (hookType === "command") {
      // `env` is a canonical field Copilot CLI supports natively on command hooks.
      // The canonical `shell` selector picks the shell-specific field; without
      // it the portable `command` field is written, which upstream copies to
      // both `bash` and `powershell`. Keying off `shell` rather than
      // `process.platform` keeps the generated file identical on every machine.
      entries.push({
        type: "command",
        ...matcherPart,
        ...resolveExportCommandPart({ def, eventName, logger }),
        ...timeoutPart,
        ...rest,
      });
    }
    // Other canonical types (`agent`, `mcp_tool`, `function`) have no Copilot
    // CLI equivalent and are skipped (the HooksProcessor warns about them).
  }
  return entries;
}

function canonicalToCopilotCliHooks(
  config: HooksConfig,
  logger?: Logger,
): Record<string, CopilotCliHookEntry[]> {
  // Keys outside the canonical schema pass through verbatim; canonical keys
  // Copilot has no field for are dropped. That includes JetBrains Junie's
  // `id`, `when` and `effort`: a hook carrying `when` is skipped before it
  // gets here (HooksProcessor), and `id` / `effort` mean nothing to Copilot.
  const canonicalSchemaKeys = Object.keys(HookDefinitionSchema.entries);
  // `copilotcli` falls back to the shared `copilot.hooks` override key when no
  // `copilotcli.hooks` block is present, then lets `copilotcli.hooks` win on
  // conflicts.
  const effectiveHooks: HooksConfig["hooks"] = {
    ...filterSupportedCopilotCliHooks(config.hooks),
    ...config.copilot?.hooks,
    ...config.copilotcli?.hooks,
  };
  const out: Record<string, CopilotCliHookEntry[]> = {};
  for (const [eventName, definitions] of Object.entries(effectiveHooks)) {
    const copilotEventName =
      lookupOwn({ record: CANONICAL_TO_COPILOTCLI_EVENT_NAMES, key: eventName }) ?? eventName;
    const entries = buildCopilotCliEntriesForEvent({
      eventName,
      definitions,
      canonicalSchemaKeys,
      logger,
    });
    if (entries.length > 0) {
      out[copilotEventName] = entries;
    }
  }
  return out;
}

/** Extract the non-command passthrough fields preserved across import. */
function importPassthrough(entry: CopilotCliHookEntry): Record<string, unknown> {
  const passthrough: Record<string, unknown> = {};
  if (entry.url !== undefined) passthrough.url = entry.url;
  if (entry.headers !== undefined) passthrough.headers = entry.headers;
  if (entry.allowedEnvVars !== undefined) passthrough.allowedEnvVars = entry.allowedEnvVars;
  if (entry.cwd !== undefined) passthrough.cwd = entry.cwd;
  if (entry.env !== undefined) passthrough.env = entry.env;
  return passthrough;
}

/**
 * Resolve the canonical command and its `shell` selector from an imported entry.
 *
 * The CLI-only `exec` form maps to canonical `command` + `args`, the exec form
 * shared with AugmentCode and Claude Code, so it no longer imports as a hook
 * with no command at all.
 *
 * A shell-specific field carries its `shell` through so re-export writes the
 * same field back. An entry using only the portable `command` field leaves
 * `shell` unset, which re-export renders as the portable field again.
 *
 * When both shell-specific fields are present, `bash` wins and a warning names
 * the ignored `powershell`. The choice is deliberately not platform-dependent:
 * importing on Windows must not produce a different canonical config than
 * importing the same file on Linux, which would make the rulesync hooks file
 * differ per machine for anyone who checks it in.
 */
function resolveImportCommand(
  entry: CopilotCliHookEntry,
  logger?: Logger,
): { command?: string; shell?: "bash" | "powershell"; args?: string[] } {
  const hasBash = typeof entry.bash === "string";
  const hasPowershell = typeof entry.powershell === "string";
  if (typeof entry.exec === "string") {
    // The shell-free form. Upstream documents `exec` as replacing the shell
    // fields, so any of them alongside it is ignored, with a warning. An
    // always-present `args` list is what marks the canonical exec form, so a
    // bare `exec` imports with an empty list.
    if (hasBash || hasPowershell || typeof entry.command === "string") {
      logger?.warn(
        "Copilot CLI hook has both exec and a shell command; using exec and ignoring the shell fields, as the hooks reference says not to combine them.",
      );
    }
    return { command: entry.exec, args: entry.args ?? [] };
  }
  if (hasBash && hasPowershell) {
    logger?.warn(
      "Copilot CLI hook has both bash and powershell commands; using bash and ignoring powershell, so the imported config does not depend on the machine the import ran on.",
    );
    return { command: entry.bash, shell: "bash" };
  } else if (hasBash) {
    return { command: entry.bash, shell: "bash" };
  } else if (hasPowershell) {
    return { command: entry.powershell, shell: "powershell" };
  }
  // Portable `command` is the documented cross-platform fallback used when
  // neither shell-specific field is present.
  return typeof entry.command === "string" ? { command: entry.command } : {};
}

function copilotCliHooksToCanonical(rawHooks: unknown, logger?: Logger): HooksConfig["hooks"] {
  if (rawHooks === null || rawHooks === undefined || typeof rawHooks !== "object") {
    return {};
  }

  const canonical: HooksConfig["hooks"] = {};
  for (const [copilotEventName, hookEntries] of Object.entries(rawHooks)) {
    const eventName =
      lookupOwn({ record: COPILOTCLI_TO_CANONICAL_EVENT_NAMES, key: copilotEventName }) ??
      copilotEventName;
    if (!Array.isArray(hookEntries)) continue;
    const defs: HooksConfig["hooks"][string] = [];
    for (const rawEntry of hookEntries) {
      const parseResult = v.safeParse(CopilotCliHookEntrySchema, rawEntry);
      if (!parseResult.success) continue;
      const entry = parseResult.data;
      const timeout = entry.timeoutSec ?? entry.timeout;
      const timeoutPart = timeout !== undefined ? { timeout } : {};
      // Preserve the matcher on import so it round-trips back to export. It is
      // only meaningful on the matcher-aware events, but keeping it on any
      // entry is harmless — export drops it again on unsupported events.
      const matcherPart =
        entry.matcher !== undefined && entry.matcher !== "" ? { matcher: entry.matcher } : {};
      const passthrough = importPassthrough(entry);

      if (entry.type === "prompt") {
        if (entry.prompt === undefined) continue;
        defs.push({ type: "prompt", prompt: entry.prompt, ...matcherPart, ...passthrough });
      } else if (entry.type === "http") {
        defs.push({ type: "http", ...matcherPart, ...timeoutPart, ...passthrough });
      } else {
        const { command, shell, args } = resolveImportCommand(entry, logger);
        defs.push({
          type: "command",
          ...(command !== undefined && { command }),
          ...(shell !== undefined && { shell }),
          ...(args !== undefined && { args }),
          ...matcherPart,
          ...timeoutPart,
          ...passthrough,
        });
      }
    }
    if (defs.length > 0) {
      canonical[eventName] = defs;
    }
  }
  return canonical;
}

/**
 * The Copilot CLI settings file carrying the `disableAllHooks` switch:
 * `.github/copilot/settings.json` (project) / `~/.copilot/settings.json`
 * (global). Both scopes document the key ("Disable all hooks (both
 * repository-level and user-level)"; the repository value takes precedence),
 * see the CLI config dir reference:
 * https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-config-dir-reference
 */
function copilotCliSettingsPaths({ global }: { global: boolean }): SharedWritePath {
  return global
    ? { relativeDirPath: COPILOT_DIR, relativeFilePath: COPILOTCLI_SETTINGS_FILE_NAME }
    : {
        relativeDirPath: COPILOTCLI_PROJECT_SETTINGS_DIR_PATH,
        relativeFilePath: COPILOTCLI_SETTINGS_FILE_NAME,
      };
}

/**
 * Read `disableAllHooks` from the scope's settings file for import. A missing
 * or unparsable file yields `undefined`: the hooks file is the import's
 * subject, and the permissions feature reports a broken settings file itself.
 */
async function readDisableAllHooks({
  outputRoot,
  global,
}: {
  outputRoot: string;
  global: boolean;
}): Promise<boolean | undefined> {
  const paths = copilotCliSettingsPaths({ global });
  const fileContent = await readFileContentOrNull(
    join(outputRoot, paths.relativeDirPath, paths.relativeFilePath),
  );
  if (fileContent === null) {
    return undefined;
  }
  try {
    const value = parseSharedConfig({ format: "json", fileContent }).disableAllHooks;
    return typeof value === "boolean" ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The settings file patched with the `copilotcli.disableAllHooks` override.
 * Only that key is owned (through the shared-config gateway), so `model`,
 * `deniedUrls` and every other user setting are preserved. It is a shared,
 * user-owned file and is never deleted.
 */
export class CopilotcliHooksSettings extends ToolFile {
  validate(): ValidationResult {
    return { success: true, error: null };
  }

  override isDeletable(): boolean {
    return false;
  }

  static async fromDisableAllHooks({
    outputRoot = process.cwd(),
    global = false,
    disableAllHooks,
  }: {
    outputRoot?: string;
    global?: boolean;
    disableAllHooks: boolean;
  }): Promise<CopilotcliHooksSettings> {
    const paths = copilotCliSettingsPaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const existingContent = (await readFileContentOrNull(filePath)) ?? "{}";
    return new CopilotcliHooksSettings({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent: applySharedConfigPatch({
        fileKey: sharedConfigFileKey(paths),
        feature: "hooks",
        existingContent,
        patch: { disableAllHooks },
        filePath,
      }),
      global,
    });
  }
}

type CopilotcliHooksParams = AiFileParams & {
  /** The settings file to patch alongside the hooks file, when authored. */
  settingsFile?: CopilotcliHooksSettings;
  /** `disableAllHooks` read from the settings file, for import. */
  disableAllHooks?: boolean;
};

export class CopilotcliHooks extends ToolHooks {
  private readonly settingsFile: CopilotcliHooksSettings | undefined;
  private readonly disableAllHooks: boolean | undefined;

  constructor({ settingsFile, disableAllHooks, ...params }: CopilotcliHooksParams) {
    super(params);
    this.settingsFile = settingsFile;
    this.disableAllHooks = disableAllHooks;
  }

  /**
   * Whether the `copilotcli.disableAllHooks` override is patched into (and
   * imported from) the Copilot CLI settings file. Subclasses that write hooks
   * somewhere the settings file does not govern (a plugin bundle) opt out.
   */
  protected static supportsSettingsFile(): boolean {
    return true;
  }

  // `disableAllHooks` is patched into the Copilot CLI settings file, which the
  // permissions feature also writes. Declared here because it is not a
  // settable path.
  static getExtraSharedWritePaths({
    global = false,
  }: { global?: boolean } = {}): SharedWritePath[] {
    return this.supportsSettingsFile() ? [copilotCliSettingsPaths({ global })] : [];
  }

  static override async getAuxiliaryFiles({
    toolHooks,
  }: {
    outputRoot?: string;
    global?: boolean;
    toolHooks?: ToolHooks;
    logger?: Logger;
  } = {}): Promise<ToolFile[]> {
    const settingsFile =
      toolHooks instanceof CopilotcliHooks ? toolHooks.getSettingsFile() : undefined;
    return settingsFile ? [settingsFile] : [];
  }

  /** The settings file to patch alongside the hooks file, when authored. */
  getSettingsFile(): CopilotcliHooksSettings | undefined {
    return this.settingsFile;
  }

  static getSettablePaths({ global = false }: { global?: boolean } = {}): ToolHooksSettablePaths {
    if (global) {
      return {
        relativeDirPath: COPILOTCLI_HOOKS_DIR_PATH,
        relativeFilePath: COPILOT_HOOKS_FILE_NAME,
      };
    }
    return {
      relativeDirPath: COPILOT_HOOKS_DIR_PATH,
      relativeFilePath: COPILOTCLI_HOOKS_FILE_NAME,
    };
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
    global = false,
  }: ToolHooksFromFileParams): Promise<CopilotcliHooks> {
    const paths = this.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const fileContent = (await readFileContentOrNull(filePath)) ?? '{"hooks":{}}';
    return new this({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent,
      validate,
      ...(this.supportsSettingsFile() && {
        disableAllHooks: await readDisableAllHooks({ outputRoot, global }),
      }),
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
  }): Promise<CopilotcliHooks> {
    const paths = this.getSettablePaths({ global });
    const config = rulesyncHooks.getJson();
    const copilotHooks = canonicalToCopilotCliHooks(config, logger);
    const fileContent = JSON.stringify({ version: 1, hooks: copilotHooks }, null, 2);
    // The settings file is only touched when the switch is authored, so a value
    // the user set by hand survives an unrelated regeneration.
    const disableAllHooks = config.copilotcli?.disableAllHooks;
    const settingsFile =
      typeof disableAllHooks === "boolean" && this.supportsSettingsFile()
        ? await CopilotcliHooksSettings.fromDisableAllHooks({ outputRoot, global, disableAllHooks })
        : undefined;
    return new this({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent,
      validate,
      settingsFile,
    });
  }

  toRulesyncHooks(options?: { logger?: Logger }): RulesyncHooks {
    const parsed: { version?: number; hooks?: unknown } = this.parseFileContentOrThrow({
      displayName: "Copilot CLI",
      parse: (fileContent) => JSON.parse(blankBom(fileContent)),
    });
    const hooks = copilotCliHooksToCanonical(parsed.hooks, options?.logger);
    return this.toRulesyncHooksDefault({
      fileContent: JSON.stringify(
        buildImportedHooksConfig({
          logger: options?.logger,
          hooks,
          overrideKey: "copilotcli",
          ...(this.disableAllHooks !== undefined && {
            extraOverride: { disableAllHooks: this.disableAllHooks },
          }),
        }),
        null,
        2,
      ),
    });
  }
}
