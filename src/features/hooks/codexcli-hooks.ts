import { join } from "node:path";

import * as smolToml from "smol-toml";

import {
  CODEXCLI_DIR,
  CODEXCLI_HOOKS_FILE_NAME,
  CODEXCLI_MCP_FILE_NAME,
} from "../../constants/codexcli-paths.js";
import type { SharedWritePath } from "../../lib/shared-file-derive.js";
import type { ValidationResult } from "../../types/ai-file.js";
import {
  type HooksConfig,
  CODEXCLI_HOOK_EVENTS,
  CODEXCLI_TO_CANONICAL_EVENT_NAMES,
  CANONICAL_TO_CODEXCLI_EVENT_NAMES,
} from "../../types/hooks.js";
import { ToolFile } from "../../types/tool-file.js";
import { getCodexcliRelativeDirPath } from "../../utils/codex-home.js";
import { formatError } from "../../utils/error.js";
import { readFileContentOrNull } from "../../utils/file.js";
import { blankBom } from "../../utils/jsonc.js";
import type { Logger } from "../../utils/logger.js";
import { PROTOTYPE_POLLUTION_KEYS } from "../../utils/prototype-pollution.js";
import { isPlainObject } from "../../utils/type-guards.js";
import {
  applySharedConfigPatch,
  CODEXCLI_CONFIG_SHARED_FILE_KEY,
} from "../shared/shared-config-gateway.js";
import { readPreviouslyOwnedHooks } from "./hooks-ownership-lock.js";
import { mergeGeneratedHookLists } from "./preserve-unowned-hook-commands.js";
import type { RulesyncHooks } from "./rulesync-hooks.js";
import type { ToolHooksConverterConfig } from "./tool-hooks-converter.js";
import {
  buildImportedHooksConfig,
  canonicalToToolHooks,
  toolHooksToCanonical,
} from "./tool-hooks-converter.js";
import {
  ToolHooks,
  type ToolHooksFromFileParams,
  type ToolHooksFromRulesyncHooksParams,
  type ToolHooksSettablePaths,
} from "./tool-hooks.js";

/** The `[hooks]` sub-table of a Codex `config.toml` that is not a hook event. */
const CODEXCLI_HOOKS_STATE_KEY = "state";

/**
 * Canonical events whose Codex hooks never block, so Codex ignores
 * `onFailure` on them.
 * @see https://github.com/openai/codex/tree/rust-v0.173.0/codex-rs/hooks/src/events
 */
const CODEXCLI_ON_FAILURE_IGNORED_EVENTS: ReadonlySet<string> = new Set([
  "sessionEnd",
  "stopCancelled",
  "preModelInvocation",
  "postModelInvocation",
]);

/** Canonical events whose Codex hook input can carry `workspace_roots`. */
const CODEXCLI_WORKSPACE_ROOTS_EVENTS: ReadonlySet<string> = new Set([
  "preToolUse",
  "postToolUse",
  "stop",
  "subagentStop",
]);

export const CODEXCLI_CONVERTER_CONFIG: ToolHooksConverterConfig = {
  supportedEvents: CODEXCLI_HOOK_EVENTS,
  canonicalToToolEventNames: CANONICAL_TO_CODEXCLI_EVENT_NAMES,
  toolToCanonicalEventNames: CODEXCLI_TO_CANONICAL_EVENT_NAMES,
  projectDirVar: "",
  // `mcp_tool` handlers (`server`, `tool`, `input`, `timeout`, `statusMessage`)
  // call a tool on an already-connected MCP server; shipped in rust-v0.148.0.
  // `prompt` and `agent` handlers are parsed by Codex but skipped.
  // https://learn.chatgpt.com/docs/hooks
  supportedHookTypes: new Set(["command", "mcp_tool"]),
  passthroughFields: ["name", "description"],
  // `commandWindows` overrides `command` on Windows; `statusMessage` is the
  // label the TUI shows while the hook runs. Both are per-handler fields of
  // `.codex/hooks.json` and carry the same name on either side. Only command
  // handlers take `commandWindows`; `statusMessage` is accepted by both.
  // https://learn.chatgpt.com/docs/hooks
  stringPassthroughFields: [
    { canonical: "commandWindows", tool: "commandWindows", commandOnly: true },
    { canonical: "statusMessage", tool: "statusMessage" },
  ],
  // `additionalContextLimit` is the token threshold above which Codex saves the
  // hook's additional context to a file and passes the path instead of the text
  // (default 2500). Per-handler field of `.codex/hooks.json`, same name on
  // either side. Command handlers have taken it from the start; `mcp_tool`
  // handlers accept it since rust-v0.174.0 (openai/codex#63922) with a
  // 1..=10000 range, see `describeMcpContextLimitClamp`.
  // https://learn.chatgpt.com/docs/hooks
  // https://github.com/openai/codex/blob/rust-v0.174.0/codex-rs/protocol/src/hooks.rs
  numberPassthroughFields: [
    {
      canonical: "additionalContextLimit",
      tool: "additionalContextLimit",
      hookTypes: new Set(["command", "mcp_tool"]),
    },
  ],
  // `async` runs a command hook in the background while Codex continues, with
  // the same input, matcher, trust review and timeout handling as a
  // synchronous one (up to eight concurrent per session). Command hooks only.
  // https://learn.chatgpt.com/docs/hooks
  //
  // `includeWorkspaceRoots` (shipped in rust-v0.178.0, openai/codex#66725) adds
  // a `workspace_roots` array to the input of a command or `mcp_tool` hook on
  // four events. Older Codex ignores the unknown key.
  // https://github.com/openai/codex/blob/rust-v0.178.0/codex-rs/protocol/src/hooks.rs
  booleanPassthroughFields: [
    { canonical: "async", tool: "async", commandOnly: true },
    {
      canonical: "includeWorkspaceRoots",
      tool: "includeWorkspaceRoots",
      hookTypes: new Set(["command", "mcp_tool"]),
      events: CODEXCLI_WORKSPACE_ROOTS_EVENTS,
    },
  ],
  // `onFailure: "block"` (shipped in rust-v0.173.0, PR #62831) makes a command
  // or `mcp_tool` handler that fails to run or returns unusable output apply
  // the event's blocking behavior; `"continue"` is the default. Codex runs
  // `async` handlers in the background, and its `SessionEnd`, `Interrupt`
  // (the turn is already interrupted) and model-request events cannot block,
  // so the field is ignored there. Older Codex ignores the unknown key.
  // https://github.com/openai/codex/blob/rust-v0.173.0/codex-rs/protocol/src/hooks.rs
  keywordPassthroughFields: [
    {
      canonical: "failClosed",
      tool: "onFailure",
      trueValue: "block",
      falseValue: "continue",
      hookTypes: new Set(["command", "mcp_tool"]),
      ignoredEvents: CODEXCLI_ON_FAILURE_IGNORED_EVENTS,
      ignoredWhenFlags: ["async"],
    },
  ],
  // Codex reads a matcher of `[A-Za-z0-9_|]` as exact names and any other as a
  // regex, so a comma or a space makes a list one that never matches.
  // https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/hooks/src/engine/matcher.rs
  joinsUnmatchableNameLists: true,
};

/**
 * Whether a JSON value holds a `null` anywhere. Codex rejects an `mcp_tool`
 * hook `input` that cannot be represented as TOML (it hashes the handler as
 * TOML for trust review), and `null` is the one JSON value TOML lacks.
 */
function containsNull(value: unknown): boolean {
  if (value === null) {
    return true;
  }
  if (Array.isArray(value)) {
    return value.some(containsNull);
  }
  if (typeof value === "object") {
    return Object.values(value).some(containsNull);
  }
  return false;
}

const WHOLE_FILE_FAILURE = "Codex fails to load the whole hooks file on such a handler";

/**
 * Why this generated handler must not be written, or `undefined` when Codex
 * can load and run it. Codex deserializes `timeout` as `Option<u64>` on every
 * handler type, and `server` / `tool` as required strings plus `input` as a
 * TOML-representable map on `mcp_tool`; a handler that fails that stops the
 * whole hooks file from loading rather than just that one hook. An empty
 * `server` / `tool` string still loads but can never resolve to a tool.
 * https://github.com/openai/codex/blob/main/codex-rs/config/src/hook_config.rs
 */
function describeRejectedHandler(handler: Record<string, unknown>): string | undefined {
  const { timeout } = handler;
  if (
    timeout !== undefined &&
    (typeof timeout !== "number" || !Number.isSafeInteger(timeout) || timeout < 0)
  ) {
    return `its "timeout" ${JSON.stringify(timeout) ?? String(timeout)} is not a non-negative integer, and ${WHOLE_FILE_FAILURE}`;
  }
  if (handler.type !== "mcp_tool") {
    return undefined;
  }
  for (const field of ["server", "tool"] as const) {
    const value = handler[field];
    if (typeof value !== "string") {
      return `it has no "${field}", and ${WHOLE_FILE_FAILURE}`;
    }
    if (value === "") {
      return `its "${field}" is empty, so it can never resolve to an MCP tool`;
    }
  }
  if (containsNull(handler.input)) {
    return `its "input" holds a null, which Codex cannot represent as TOML, and ${WHOLE_FILE_FAILURE}`;
  }
  return undefined;
}

/**
 * The upper bound Codex puts on `additionalContextLimit` for `mcp_tool`
 * handlers (`MAX_MCP_HOOK_CONTEXT_TOKENS`).
 * @see https://github.com/openai/codex/blob/rust-v0.174.0/codex-rs/protocol/src/hooks.rs
 */
const CODEXCLI_MAX_MCP_HOOK_CONTEXT_TOKENS = 10_000;

/**
 * Why the tool will not use this `mcp_tool` handler's `additionalContextLimit`
 * as written, or `undefined` when it will. On `mcp_tool` handlers Codex takes
 * 1..=10000 and replaces `0` or anything above 10000 with 10000 and a warning
 * (openai/codex#63922), unlike `command` handlers where `0` turns spilling
 * off. The value is still written as authored; this only explains the clamp.
 * `toolName` names the tool in the explanation, since the handler filter is
 * shared with the other tools that read a Codex-shaped `hooks.json`.
 */
function describeMcpContextLimitClamp({
  handler,
  toolName,
}: {
  handler: Record<string, unknown>;
  toolName: string;
}): string | undefined {
  const limit = handler.additionalContextLimit;
  if (handler.type !== "mcp_tool" || typeof limit !== "number") {
    return undefined;
  }
  if (limit >= 1 && limit <= CODEXCLI_MAX_MCP_HOOK_CONTEXT_TOKENS) {
    return undefined;
  }
  return (
    `its "additionalContextLimit" ${limit} is outside the 1..=${CODEXCLI_MAX_MCP_HOOK_CONTEXT_TOKENS} ` +
    `range ${toolName} accepts on "mcp_tool" hooks, so ${toolName} warns and uses ${CODEXCLI_MAX_MCP_HOOK_CONTEXT_TOKENS} instead`
  );
}

/**
 * Drop the generated handlers Codex would refuse to load (or could never
 * run), and warn about the `mcp_tool` ones Codex loads but skips (`SessionEnd`
 * MCP hooks are skipped with a startup warning) or whose
 * `additionalContextLimit` Codex clamps. Matcher groups left without
 * handlers are removed. https://learn.chatgpt.com/docs/hooks
 */
function filterCodexHandlers({
  hooks,
  toolLabel,
  toolName,
  describeRejected,
  logger,
}: {
  hooks: Record<string, unknown[]>;
  /** The target the warnings are about (`Codex CLI`, `Codex CLI plugin`). */
  toolLabel: string;
  /** The program whose behavior the warnings explain (`Codex`). */
  toolName: string;
  describeRejected: (handler: Record<string, unknown>) => string | undefined;
  logger?: Logger;
}): Record<string, unknown[]> {
  const result: Record<string, unknown[]> = {};
  const skippedSessionEndTools: string[] = [];
  for (const [eventName, groups] of Object.entries(hooks)) {
    const kept: unknown[] = [];
    for (const group of groups) {
      const entry = group as { hooks?: unknown };
      if (!Array.isArray(entry.hooks)) {
        kept.push(group);
        continue;
      }
      const handlers = entry.hooks.filter((handler: Record<string, unknown>) => {
        const reason = describeRejected(handler);
        if (reason !== undefined) {
          logger?.warn(
            `Skipping a "${String(handler.type)}" hook on ${toolLabel} "${eventName}": ${reason}.`,
          );
          return false;
        }
        const clamp = describeMcpContextLimitClamp({ handler, toolName });
        if (clamp !== undefined) {
          logger?.warn(`A "mcp_tool" hook on ${toolLabel} "${eventName}": ${clamp}.`);
        }
        if (eventName === "SessionEnd" && handler.type === "mcp_tool") {
          skippedSessionEndTools.push(`${String(handler.server)}/${String(handler.tool)}`);
        }
        return true;
      });
      if (handlers.length > 0) {
        kept.push({ ...entry, hooks: handlers });
      }
    }
    if (kept.length > 0) {
      result[eventName] = kept;
    }
  }
  if (skippedSessionEndTools.length > 0) {
    logger?.warn(
      `${toolName} skips "mcp_tool" hooks on "SessionEnd" with a startup warning, so these are written but will not run: ${skippedSessionEndTools.join(", ")}.`,
    );
  }
  return result;
}

/**
 * Generate the content of a Codex-shaped `hooks.json` (`{ hooks: { <Event>:
 * [matcher groups] } }`) at `relativeDirPath/relativeFilePath`. Shared by the
 * Codex CLI target and tools that read the same document (OpenBitFun), which
 * differ only in where the file lives, which events and handler types they
 * run, and which rulesync override section they read.
 */
export async function buildCodexStyleHooksFile({
  outputRoot,
  relativeDirPath,
  relativeFilePath,
  rulesyncHooks,
  toolOverrideHooks,
  converterConfig,
  toolLabel,
  toolName,
  describeRejected = describeRejectedHandler,
  preserveUnowned,
  logger,
}: {
  outputRoot: string;
  relativeDirPath: string;
  relativeFilePath: string;
  rulesyncHooks: RulesyncHooks;
  toolOverrideHooks: HooksConfig["hooks"] | undefined;
  converterConfig: ToolHooksConverterConfig;
  /** The target the warnings are about (`Codex CLI`, `OpenBitFun`). */
  toolLabel: string;
  /**
   * The program whose loading behavior the warnings explain: `Codex` for the
   * Codex CLI target and plugin, `OpenBitFun` for OpenBitFun.
   */
  toolName: string;
  /**
   * Why the tool would refuse to load (or could never run) a generated
   * handler, or `undefined` when it is fine; such handlers are dropped with a
   * warning. Defaults to Codex CLI's rules.
   */
  describeRejected?: (handler: Record<string, unknown>) => string | undefined;
  preserveUnowned: boolean;
  logger?: Logger;
}): Promise<{ fileContent: string; owned: ReturnType<typeof mergeGeneratedHookLists>["owned"] }> {
  const filePath = join(outputRoot, relativeDirPath, relativeFilePath);
  const existingContent = (await readFileContentOrNull(filePath)) ?? "";
  const toolHooks = filterCodexHandlers({
    hooks: canonicalToToolHooks({
      config: rulesyncHooks.getJson(),
      toolOverrideHooks,
      converterConfig,
      logger,
    }),
    toolLabel,
    toolName,
    describeRejected,
    logger,
  });
  const previouslyOwned = preserveUnowned
    ? await readPreviouslyOwnedHooks({ outputRoot, relativeDirPath })
    : undefined;
  const merged = mergeGeneratedHookLists({
    existingContent,
    generatedHooks: toolHooks,
    shape: "matcher-groups",
    preserveUnowned,
    previouslyOwned,
    logger,
  });
  return { fileContent: JSON.stringify({ hooks: merged.hooks }, null, 2), owned: merged.owned };
}

/**
 * Convert the parsed content of a Codex-shaped `hooks.json` back to the
 * rulesync hooks JSON, with tool-only hooks under `overrideKey`.
 */
export function codexStyleHooksToRulesyncContent({
  parsed,
  converterConfig,
  overrideKey,
  logger,
}: {
  parsed: { hooks?: unknown };
  converterConfig: ToolHooksConverterConfig;
  overrideKey: string;
  logger?: Logger;
}): string {
  const hooks = toolHooksToCanonical({ hooks: parsed.hooks, converterConfig, logger });
  return JSON.stringify(buildImportedHooksConfig({ logger, hooks, overrideKey }), null, 2);
}

/**
 * The hook event arrays declared inline under `[hooks]` in a parsed Codex
 * `config.toml` (`[[hooks.<Event>]]` matcher groups, the same shape as the
 * `hooks` object of `hooks.json`). `[hooks.state]` is not an event: it holds
 * the per-hook trust and enabled state Codex records in the user config, so it
 * is skipped, as is any event without matcher groups.
 * @see https://learn.chatgpt.com/docs/hooks
 */
function getInlineConfigTomlHooks(configToml: unknown): Record<string, unknown[]> {
  if (!isPlainObject(configToml) || !isPlainObject(configToml.hooks)) {
    return {};
  }
  const result: Record<string, unknown[]> = {};
  for (const [eventName, groups] of Object.entries(configToml.hooks)) {
    if (
      eventName === CODEXCLI_HOOKS_STATE_KEY ||
      PROTOTYPE_POLLUTION_KEYS.has(eventName) ||
      !Array.isArray(groups) ||
      groups.length === 0
    ) {
      continue;
    }
    result[eventName] = groups;
  }
  return result;
}

/**
 * The Codex configuration directory below the output root: `.codex`, or `.` in
 * global scope when `CODEX_HOME` names it.
 */
function getCodexConfigDirPath(global: boolean | undefined): string {
  return getCodexcliRelativeDirPath({ global, relativeDirPath: CODEXCLI_DIR });
}

/**
 * Read the inline `[hooks]` events of `.codex/config.toml`, or an empty object
 * when the file is missing or is not valid TOML (the features that own the
 * rest of that file report a parse error themselves).
 */
async function readInlineConfigTomlHooks({
  outputRoot,
  global,
}: {
  outputRoot: string;
  global: boolean | undefined;
}): Promise<Record<string, unknown[]>> {
  const content = await readFileContentOrNull(
    join(outputRoot, getCodexConfigDirPath(global), CODEXCLI_MCP_FILE_NAME),
  );
  if (content === null) {
    return {};
  }
  try {
    return getInlineConfigTomlHooks(smolToml.parse(content));
  } catch {
    return {};
  }
}

/**
 * Build the content for `.codex/config.toml`, cleaning up the deprecated `codex_hooks` key.
 * Reads the existing file (if any), parses TOML, and returns the content without writing to
 * disk. The caller is responsible for writing via the normal write phase.
 *
 * Hooks are GA and enabled by default in Codex CLI, so `[features] hooks = true` is no longer
 * required and is intentionally NOT force-written here (doing so used to be harmless/idempotent,
 * but is now redundant and could mask a user's own `hooks = false` opt-out on a later edit).
 * See https://developers.openai.com/codex/hooks. Only the legacy `codex_hooks` alias — superseded
 * by `hooks` — is still cleaned up.
 */
async function buildCodexConfigTomlContent({
  outputRoot,
  global,
  logger,
}: {
  outputRoot: string;
  global: boolean;
  logger?: Logger;
}): Promise<string> {
  const configDirPath = getCodexConfigDirPath(global);
  const configPath = join(outputRoot, configDirPath, CODEXCLI_MCP_FILE_NAME);
  const existingContent = (await readFileContentOrNull(configPath)) ?? "";
  let configToml: smolToml.TomlPrimitive;
  try {
    configToml = smolToml.parse(existingContent || smolToml.stringify({}));
  } catch (error) {
    throw new Error(
      `Failed to parse existing Codex CLI config at ${configPath}: ${formatError(error)}`,
      {
        cause: error,
      },
    );
  }

  // Codex also reads hooks declared inline under `[hooks]` in the same layer's
  // `config.toml`, loads them together with `hooks.json`, and warns at
  // startup; a hook declared in both runs twice. The inline table is the
  // user's own content, so it is left in place and reported instead.
  // https://learn.chatgpt.com/docs/hooks
  const inlineEvents = Object.keys(getInlineConfigTomlHooks(configToml));
  if (inlineEvents.length > 0) {
    logger?.warn(
      `${join(configDirPath, CODEXCLI_MCP_FILE_NAME)} declares hooks inline under [hooks] (${inlineEvents.join(", ")}). Codex loads them together with the generated ${join(configDirPath, CODEXCLI_HOOKS_FILE_NAME)}, warns at startup, and runs a hook declared in both places twice. Move them into .rulesync/hooks.json ("rulesync import" reads them) and remove the inline [hooks] events.`,
    );
  }

  let features: smolToml.TomlTable | undefined;
  if (typeof configToml.features === "object" && configToml.features !== null) {
    features = { ...(configToml.features as smolToml.TomlTable) };
    delete features.codex_hooks;
  }

  return applySharedConfigPatch({
    fileKey: CODEXCLI_CONFIG_SHARED_FILE_KEY,
    feature: "hooks",
    existingContent,
    patch: { features },
    filePath: configPath,
  });
}

/**
 * Represents the `.codex/config.toml` file as a generated ToolFile,
 * so it goes through the normal write phase and respects dry-run mode.
 */
export class CodexcliConfigToml extends ToolFile {
  validate(): ValidationResult {
    return { success: true, error: null };
  }

  static async fromOutputRoot({
    outputRoot,
    global = false,
    logger,
  }: {
    outputRoot: string;
    global?: boolean;
    logger?: Logger;
  }): Promise<CodexcliConfigToml> {
    const fileContent = await buildCodexConfigTomlContent({ outputRoot, global, logger });
    return new CodexcliConfigToml({
      outputRoot,
      relativeDirPath: getCodexConfigDirPath(global),
      relativeFilePath: CODEXCLI_MCP_FILE_NAME,
      fileContent,
    });
  }
}

export class CodexcliHooks extends ToolHooks {
  static getSettablePaths({ global = false }: { global?: boolean } = {}): ToolHooksSettablePaths {
    return {
      relativeDirPath: getCodexConfigDirPath(global),
      relativeFilePath: CODEXCLI_HOOKS_FILE_NAME,
    };
  }

  // Codex CLI enables hooks by also writing `.codex/config.toml`, a file the MCP
  // and permissions features share. Declared here because it is not a settable path.
  static getExtraSharedWritePaths({
    global = false,
  }: { global?: boolean } = {}): SharedWritePath[] {
    return [
      { relativeDirPath: getCodexConfigDirPath(global), relativeFilePath: CODEXCLI_MCP_FILE_NAME },
    ];
  }

  static async fromRulesyncHooks({
    outputRoot = process.cwd(),
    rulesyncHooks,
    validate = true,
    global = false,
    preserveUnowned = false,
    logger,
  }: ToolHooksFromRulesyncHooksParams & {
    global?: boolean;
    logger?: Logger;
  }): Promise<CodexcliHooks> {
    const paths = CodexcliHooks.getSettablePaths({ global });
    const { fileContent, owned } = await buildCodexStyleHooksFile({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      rulesyncHooks,
      toolOverrideHooks: rulesyncHooks.getJson().codexcli?.hooks,
      converterConfig: CODEXCLI_CONVERTER_CONFIG,
      toolLabel: "Codex CLI",
      toolName: "Codex",
      preserveUnowned,
      logger,
    });

    return new CodexcliHooks({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent,
      ownedHookRefs: preserveUnowned ? owned : undefined,
      validate,
    });
  }

  /**
   * Reads `.codex/hooks.json` and appends the hooks declared inline under
   * `[hooks]` in the same layer's `config.toml`, which Codex loads as well, so
   * an import sees every hook Codex runs. The inline matcher groups follow the
   * `hooks.json` ones for each event. The returned instance only feeds the
   * import; it is never written back.
   * @see https://learn.chatgpt.com/docs/hooks
   */
  static override async fromFile(params: ToolHooksFromFileParams): Promise<ToolHooks> {
    const toolHooks = await super.fromFile(params);
    const { outputRoot = process.cwd(), validate = true, logger } = params;
    const inlineHooks = await readInlineConfigTomlHooks({ outputRoot, global: params.global });
    const inlineEvents = Object.keys(inlineHooks);
    if (inlineEvents.length === 0) {
      return toolHooks;
    }
    let parsed: unknown;
    try {
      // A blank hooks.json does not cost the inline hooks.
      parsed = JSON.parse(blankBom(toolHooks.getFileContent()).trim() || "{}");
    } catch {
      // Left for toRulesyncHooks to report with the file name.
      return toolHooks;
    }
    if (!isPlainObject(parsed) || (parsed.hooks !== undefined && !isPlainObject(parsed.hooks))) {
      // Left for toRulesyncHooks to handle as it does without inline hooks.
      return toolHooks;
    }
    const fileHooks = isPlainObject(parsed.hooks) ? parsed.hooks : {};
    const mergedHooks: Record<string, unknown> = { ...fileHooks };
    for (const [eventName, groups] of Object.entries(inlineHooks)) {
      const existing = mergedHooks[eventName];
      mergedHooks[eventName] = [...(Array.isArray(existing) ? existing : []), ...groups];
    }
    const paths = this.getSettablePaths({ global: params.global });
    logger?.info(
      `Imported the hooks declared inline under [hooks] in ${join(paths.relativeDirPath, CODEXCLI_MCP_FILE_NAME)} (${inlineEvents.join(", ")}) together with ${join(paths.relativeDirPath, CODEXCLI_HOOKS_FILE_NAME)}. "rulesync generate" writes them to ${join(paths.relativeDirPath, CODEXCLI_HOOKS_FILE_NAME)}, so remove the inline [hooks] events afterwards or Codex runs them twice.`,
    );
    return this.instantiate({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent: JSON.stringify({ ...parsed, hooks: mergedHooks }, null, 2),
      validate,
    });
  }

  toRulesyncHooks({ logger }: { logger?: Logger } = {}): RulesyncHooks {
    const parsed: { hooks?: unknown } = this.parseFileContentOrThrow({
      displayName: "Codex CLI",
      parse: (fileContent) => JSON.parse(blankBom(fileContent)),
    });
    return this.toRulesyncHooksDefault({
      fileContent: codexStyleHooksToRulesyncContent({
        parsed,
        converterConfig: CODEXCLI_CONVERTER_CONFIG,
        overrideKey: "codexcli",
        logger,
      }),
    });
  }

  static override supportsPreserveUnowned(): boolean {
    return true;
  }

  static override async getAuxiliaryFiles(
    params: {
      outputRoot?: string;
      global?: boolean;
      toolHooks?: ToolHooks;
      logger?: Logger;
    } = {},
  ): Promise<ToolFile[]> {
    const { outputRoot = process.cwd(), global = false, logger } = params;
    return [
      await CodexcliConfigToml.fromOutputRoot({ outputRoot, global, logger }),
      ...(await super.getAuxiliaryFiles(params)),
    ];
  }
}
