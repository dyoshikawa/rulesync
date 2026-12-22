import { join } from "node:path";

import * as smolToml from "smol-toml";

import { GROKBUILD_CONFIG_FILE_NAME, GROKBUILD_DIR } from "../../constants/grokbuild-paths.js";
import type { AiFileParams } from "../../types/ai-file.js";
import {
  GROKBUILD_WEB_SEARCH_ALLOWED_DOMAINS_MAX,
  PermissionActionSchema,
  type GrokbuildToolsetOverride,
  type PermissionAction,
  type PermissionsConfig,
} from "../../types/permissions.js";
import { uniq } from "../../utils/array.js";
import { formatError } from "../../utils/error.js";
import { readFileContentOrNull } from "../../utils/file.js";
import type { Logger } from "../../utils/logger.js";
import { getOrCreateOwn, lookupOwn } from "../../utils/own-lookup.js";
import { isRecord, isStringArray, toRecord } from "../../utils/type-guards.js";
import * as v from "../../utils/valibot.js";
import { applySharedConfigPatch, sharedConfigFileKey } from "../shared/shared-config-gateway.js";
import { RulesyncPermissions } from "./rulesync-permissions.js";
import { honorAllToolsRestrictions } from "./shadowed-allows.js";
import {
  ALL_TOOLS_PERMISSION_CATEGORY,
  CATCH_ALL_PATTERN,
  MCP_CATEGORY_PREFIX,
} from "./shell-command-categories.js";
import { isStricterAction, PERMISSION_ACTION_PRIORITY } from "./single-action-collapse.js";
import {
  ToolPermissions,
  type ToolPermissionsFromFileParams,
  type ToolPermissionsFromRulesyncPermissionsParams,
  type ToolPermissionsSettablePaths,
} from "./tool-permissions.js";

// Grok stores the coarse permission toggle as `[ui] permission_mode` in
// config.toml (kept as a backward-compatible fallback) and the fine-grained
// rules as Claude-style entries under the `[permission]` allow/deny/ask arrays.
// https://docs.x.ai/build/settings/reference
// https://docs.x.ai/build/modes-and-commands
const GROKBUILD_UI_KEY = "ui";
const GROKBUILD_PERMISSION_MODE_KEY = "permission_mode";
const GROKBUILD_PERMISSION_KEY = "permission";
// `[toolset.web_search]` / `[toolset.web_fetch]` domain lists, read by Grok
// from the user config only (requirements > user config.toml > managed).
// https://docs.x.ai/build/settings/reference
const GROKBUILD_TOOLSET_KEY = "toolset";
const GROKBUILD_TOOLSET_DOMAIN_KEYS = {
  web_search: ["allowed_domains", "excluded_domains"],
  web_fetch: ["allowed_domains"],
} as const;

type GrokPermissionMode = "ask" | "always-approve";

// The coarse modes rulesync derives. Only a `[ui] permission_mode` that already
// holds one of these is kept in sync on `generate --global`. A missing key is
// never added: since Grok 1.0.80 a TUI session with no `permission_mode` starts
// in `auto` (classifier-based review), so adding `ask` would silently move users
// off that default. Any other value (`auto`, `default`) has no canonical
// counterpart and is left alone too.
// https://docs.x.ai/build/features/permissions
const GROKBUILD_DERIVED_PERMISSION_MODES: ReadonlySet<unknown> = new Set<GrokPermissionMode>([
  "ask",
  "always-approve",
]);

// Canonical category ⇒ Grok Claude-style tool prefix. Grok exposes no separate
// `Write` tool (writes gate through `Edit`), so `write` collapses onto `Edit`;
// `Glob` is an accepted alias onto the same filter as `Grep` (upstream
// `tool_name_to_filter`: `"Grep" | "Glob" => Some(ToolFilter::Grep)`), so it
// is emitted under its own spelling and enforced like a `Grep` rule. `agent`
// maps onto `AgentMessage`, the nearest named filter (added in Grok 1.0.10),
// which gates only messages sent to an already-running subagent — not the
// launch of one, which upstream `AccessKind::from` checks as an `Edit` access
// on an internal `task:<subagent_type>` key we deliberately do not target.
// Its pattern tests the *target subagent id* (glob or prefix), not the
// subagent type a Claude Code `Agent(...)` rule names, so a canonical `agent`
// rule controls steering messages to Grok subagents, never their start. The
// only category
// with no Grok tool at all is `notebookedit`, which is skipped. MCP categories
// are handled separately (see `buildGrokEntry`).
// https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-workspace/src/permission/rules.rs
const CATEGORY_TO_GROK_TOOL: Record<string, string> = {
  bash: "Bash",
  read: "Read",
  edit: "Edit",
  write: "Edit",
  grep: "Grep",
  glob: "Glob",
  webfetch: "WebFetch",
  websearch: "WebSearch",
  agent: "AgentMessage",
};

// Grok's legacy spellings of the `AgentMessage` filter. Upstream still parses
// them so already-persisted policies keep loading; rulesync reads them on
// import but always emits the canonical `AgentMessage`.
const GROK_LEGACY_AGENT_MESSAGE_TOOLS = ["SendSubagentMessage", "SendAgentMessage"] as const;

// Grok tool prefix ⇒ canonical category (inverse of the above; `write` is not
// recovered because it collapses onto `Edit` on export — a documented lossy
// mapping). `Grep` and `Glob` share one Grok filter but are kept apart here so
// each spelling round-trips to the category it was authored under. `MCPTool`
// is handled separately in `parseGrokEntry`.
const GROK_TOOL_TO_CATEGORY: Record<string, string> = {
  Bash: "bash",
  Read: "read",
  Edit: "edit",
  Grep: "grep",
  Glob: "glob",
  WebFetch: "webfetch",
  WebSearch: "websearch",
  AgentMessage: "agent",
  ...Object.fromEntries(GROK_LEGACY_AGENT_MESSAGE_TOOLS.map((tool) => [tool, "agent"])),
};

const GROK_MCP_TOOL = "MCPTool";

// Grok's bare `*` rule matches every tool: upstream `parse_rule` finds no
// tool name in it, so it lands on `ToolFilter::Any`, which `tool_filter_matches`
// treats as matching every access kind. It is the counterpart of the canonical
// all-tools `*` category, but only for the catch-all pattern — Grok has no
// `*(...)` spelling, and globs are not supported in the tool-name position.
// https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/22-permissions-and-safety.md
const GROK_ALL_TOOLS_ENTRY = "*";

// The verbose `[[permission.rules]]` spelling of the same `ToolFilter::Any`.
const GROK_VERBOSE_ANY_TOOL = "any";

// Lowercased view of the tool tables above, used to resolve the `tool` field of
// a verbose `[[permission.rules]]` entry. The settings reference spells the two
// forms differently — the verbose `tool` field takes
// `any | bash | edit | read | grep | mcp | webfetch` (lowercase) while the
// compact array entries are capitalized (`Bash(git *)`, `MCPTool(server__*)`) —
// so the verbose lookup is case-insensitive and accepts both spellings.
// The verbose form spells the agent filter `agent_message` (serde rename on
// upstream `ToolFilter`, with the lowercased compact name as an accepted alias), so that
// underscore spelling is added on top of the lowercased compact names.
const GROK_TOOL_TO_CATEGORY_LOWER: Record<string, string> = {
  ...Object.fromEntries(
    Object.entries(GROK_TOOL_TO_CATEGORY).map(([tool, category]) => [tool.toLowerCase(), category]),
  ),
  agent_message: "agent",
};

// Both spellings of Grok's MCP tool: `mcp` is the documented verbose value,
// and the lowercased compact name (`MCPTool`) is accepted for symmetry.
const GROK_MCP_TOOL_ALIASES: ReadonlySet<string> = new Set(["mcp", GROK_MCP_TOOL.toLowerCase()]);

// Key of the verbose rule form inside `[permission]`.
const GROKBUILD_PERMISSION_RULES_KEY = "rules";

// Categories whose pattern is a file-path glob on the Grok side (`Read`,
// `Edit`, `Grep`, `Glob`). Their anchors differ from Claude Code's: Claude
// reads a leading `//` as an absolute path, while Grok treats a leading `//` as
// literal glob text and spells an absolute path with a single `/`. A leading
// `~/` names the home directory on both (on Grok from 1.0.73 on; older builds
// read it literally), so it is passed through unchanged.
// https://code.claude.com/docs/en/permissions
// https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/22-permissions-and-safety.md
const GROK_PATH_PATTERN_CATEGORIES: ReadonlySet<string> = new Set([
  "read",
  "edit",
  "write",
  "grep",
  "glob",
]);

const CLAUDE_ABSOLUTE_PATH_PREFIX = "//";

/**
 * Rewrite a canonical path pattern into the anchor Grok understands. A
 * Claude-style `//abs` absolute pattern becomes `/abs`; without this the rule
 * would match nothing on Grok, so a `deny` or `ask` rule would silently give
 * no protection. Every other pattern is returned unchanged.
 */
function toGrokPathPattern(category: string, pattern: string): string {
  if (!GROK_PATH_PATTERN_CATEGORIES.has(category)) {
    return pattern;
  }
  if (!pattern.startsWith(CLAUDE_ABSOLUTE_PATH_PREFIX)) {
    return pattern;
  }
  // Collapse every leading slash to one: `///etc` is still `/etc`.
  return `/${pattern.replace(/^\/+/, "")}`;
}

/**
 * Build a Grok Claude-style permission entry (e.g. `Bash(git *)`, `Read`,
 * `MCPTool(server__tool)`) from a canonical category + pattern. Returns `null`
 * for categories Grok cannot express so callers can skip them.
 *
 * Scoped MCP categories (`mcp__<remainder>`) fold their address into the
 * parentheses (`MCPTool(<remainder>)`); the bare `mcp` category becomes
 * `MCPTool`. For every other tool, a `*` pattern emits the bare tool name and a
 * concrete pattern emits `Tool(pattern)`. The all-tools `*` category becomes
 * Grok's bare `*` rule for its catch-all pattern only; a narrower pattern
 * under it has no Grok spelling and returns `null`. A Claude-style `//abs`
 * path pattern on a file tool is rewritten to Grok's `/abs` (see
 * `toGrokPathPattern`).
 */
function buildGrokEntry(category: string, pattern: string): string | null {
  if (category === ALL_TOOLS_PERMISSION_CATEGORY) {
    return pattern === CATCH_ALL_PATTERN ? GROK_ALL_TOOLS_ENTRY : null;
  }
  if (category.startsWith(MCP_CATEGORY_PREFIX)) {
    const remainder = category.slice(MCP_CATEGORY_PREFIX.length);
    return remainder.length > 0 ? `${GROK_MCP_TOOL}(${remainder})` : GROK_MCP_TOOL;
  }
  if (category === "mcp") {
    return pattern === CATCH_ALL_PATTERN || pattern === ""
      ? GROK_MCP_TOOL
      : `${GROK_MCP_TOOL}(${pattern})`;
  }
  const tool = lookupOwn({ record: CATEGORY_TO_GROK_TOOL, key: category });
  if (tool === undefined) {
    return null;
  }
  return pattern === CATCH_ALL_PATTERN || pattern === ""
    ? tool
    : `${tool}(${toGrokPathPattern(category, pattern)})`;
}

/**
 * Parse a Grok Claude-style permission entry back into a canonical category +
 * pattern. Entries without parentheses are treated as catch-all (`*`), and the
 * bare `*` rule becomes the all-tools `*` category. Returns `null` for tool
 * prefixes with no canonical equivalent.
 */
function parseGrokEntry(entry: string): { category: string; pattern: string } | null {
  const trimmed = entry.trim();
  const parenIndex = trimmed.indexOf("(");
  let tool: string;
  let inner: string;
  if (parenIndex === -1 || !trimmed.endsWith(")")) {
    tool = trimmed;
    inner = "";
  } else {
    tool = trimmed.slice(0, parenIndex);
    inner = trimmed.slice(parenIndex + 1, -1).trim();
  }

  if (parenIndex === -1 && tool === GROK_ALL_TOOLS_ENTRY) {
    return { category: ALL_TOOLS_PERMISSION_CATEGORY, pattern: CATCH_ALL_PATTERN };
  }

  if (parenIndex === -1 && tool.startsWith(MCP_CATEGORY_PREFIX)) {
    return parseClaudeStyleMcpEntry(tool);
  }

  if (tool === GROK_MCP_TOOL) {
    return inner.length > 0
      ? { category: `${MCP_CATEGORY_PREFIX}${inner}`, pattern: CATCH_ALL_PATTERN }
      : { category: "mcp", pattern: CATCH_ALL_PATTERN };
  }

  const category = lookupOwn({ record: GROK_TOOL_TO_CATEGORY, key: tool });
  if (category === undefined) {
    return null;
  }
  return { category, pattern: inner.length > 0 ? inner : CATCH_ALL_PATTERN };
}

/**
 * Parse the `.claude/settings.json` spelling `mcp__<server>[__<tool>]` that
 * Grok also accepts in the compact arrays (paren-less only). Grok strips the
 * `mcp__` prefix and matches the rest against its `<server>__<tool>` names:
 * `mcp__*` covers every MCP tool, a server-only `mcp__github` becomes
 * `github__*`, and `mcp__github__get_issue` stays exact — the same
 * canonical categories `MCPTool`, `MCPTool(github__*)` and
 * `MCPTool(github__get_issue)` import to. A bare `mcp__` matches nothing
 * upstream, so it has no canonical equivalent.
 * https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-permission-rules/src/rules.rs
 */
function parseClaudeStyleMcpEntry(entry: string): { category: string; pattern: string } | null {
  const rest = entry.slice(MCP_CATEGORY_PREFIX.length);
  if (rest.length === 0) {
    return null;
  }
  if (rest === CATCH_ALL_PATTERN) {
    return { category: "mcp", pattern: CATCH_ALL_PATTERN };
  }
  const address = rest.includes("__") ? rest : `${rest}__*`;
  return { category: `${MCP_CATEGORY_PREFIX}${address}`, pattern: CATCH_ALL_PATTERN };
}

/**
 * Parse one entry of the verbose `[[permission.rules]]` form
 * (`{ action = "allow", tool = "bash", pattern = "git *" }`) into a canonical
 * category + pattern + action. Unlike the compact array entries these are TOML
 * tables, so the tool name arrives as its own field instead of an entry string.
 * Returns `null` for malformed entries and for tools with no canonical
 * equivalent, so callers can skip them (the whole `rules` array is preserved
 * verbatim on generate regardless).
 */
function parseGrokRule(
  rule: unknown,
): { category: string; pattern: string; action: PermissionAction } | null {
  if (!isRecord(rule)) {
    return null;
  }
  const { action: rawAction, tool, pattern } = rule;
  const parsedAction = v.safeParse(PermissionActionSchema, rawAction);
  if (!parsedAction.success) {
    return null;
  }
  const action = parsedAction.data;
  if (typeof tool !== "string") {
    return null;
  }
  if (pattern !== undefined && typeof pattern !== "string") {
    return null;
  }
  const trimmedPattern = pattern?.trim() ?? "";
  const resolvedPattern = trimmedPattern.length > 0 ? trimmedPattern : CATCH_ALL_PATTERN;

  const lowerTool = tool.trim().toLowerCase();
  if (lowerTool === GROK_VERBOSE_ANY_TOOL) {
    // Only the tool-wide form has a canonical counterpart (mirrors the compact
    // bare `*`); a pattern-scoped `any` rule is skipped like other unmodeled
    // rules and stays in the preserved `rules` array.
    return resolvedPattern === CATCH_ALL_PATTERN
      ? { category: ALL_TOOLS_PERMISSION_CATEGORY, pattern: CATCH_ALL_PATTERN, action }
      : null;
  }
  if (GROK_MCP_TOOL_ALIASES.has(lowerTool)) {
    // Mirrors `parseGrokEntry`: an MCP address folds into the category so the
    // canonical side keeps the scoped `mcp__<address>` shape.
    return resolvedPattern === CATCH_ALL_PATTERN
      ? { category: "mcp", pattern: CATCH_ALL_PATTERN, action }
      : {
          category: `${MCP_CATEGORY_PREFIX}${resolvedPattern}`,
          pattern: CATCH_ALL_PATTERN,
          action,
        };
  }

  // `hasOwn` so a `tool` naming an inherited `Object.prototype` member
  // (`constructor`, `toString`, ...) is rejected instead of resolving to a
  // bogus category.
  if (!Object.hasOwn(GROK_TOOL_TO_CATEGORY_LOWER, lowerTool)) {
    return null;
  }
  const category = GROK_TOOL_TO_CATEGORY_LOWER[lowerTool];
  if (category === undefined) {
    return null;
  }
  return { category, pattern: resolvedPattern, action };
}

/**
 * Permissions adapter for the xAI Grok Build (`grokbuild`).
 *
 * Grok Build CLI ships a Claude-style rule system under `[permission]` in
 * `~/.grok/config.toml`: `allow` / `deny` / `ask` arrays of entries such as
 * `Bash(git *)`, `Read(src/**)`, `Edit`, `Grep`, `MCPTool(server__tool)`,
 * `WebFetch`, and `WebSearch`, evaluated with precedence `deny > ask > allow`
 * (https://docs.x.ai/build/settings/reference). rulesync's canonical
 * per-category, per-pattern model maps almost 1:1:
 *   - Generate: each `permission.<category>.<pattern> = allow|ask|deny` becomes
 *     the matching Grok entry and is bucketed into the `[permission]` array for
 *     that action. `bash|read|edit|grep|glob|webfetch|websearch|agent` map to
 *     their Grok tool; `write` collapses onto `Edit` (Grok has no `Write`
 *     tool); `glob` maps to `Glob` (an upstream alias of the `Grep` filter);
 *     `agent` maps to `AgentMessage` (which gates messages to a running
 *     subagent rather than its launch, and whose pattern is a subagent id
 *     rather than a subagent type); `mcp__*` maps to `MCPTool(...)` (a scoped
 *     MCP category folds its address into the parentheses, so a non-`*`
 *     argument pattern on it is not represented); the all-tools `*` category
 *     maps to Grok's bare `*` rule (which matches every tool) for its
 *     catch-all pattern, while a narrower `*` pattern is skipped with a
 *     warning. The one category with no Grok tool (`notebookedit`) is
 *     skipped (with a warning when it carries a `deny` rule, to surface the
 *     gap). When two canonical rules collapse onto the same Grok
 *     entry with different actions (e.g. `edit` allow + `write` deny → `Edit`),
 *     the strictest wins (`deny > ask > allow`) and a warning is logged, so the
 *     entry never lands contradictorily in two arrays.
 *   - Import: both documented `[permission]` forms are parsed back into
 *     canonical categories — the compact `allow`/`deny`/`ask` arrays and the
 *     verbose `[[permission.rules]]` tables
 *     (`{ action = "allow", tool = "bash", pattern = "git *" }`), whose `tool`
 *     field is matched case-insensitively against the same tool table, plus
 *     the documented `mcp` alias for the compact form's `MCPTool`. A bare `*`
 *     entry and a tool-wide verbose `any` rule both import as the all-tools
 *     `*` category. Rules
 *     from the two forms are merged with the same `deny > ask > allow`
 *     precedence. When neither form carries a rule (older configs), the coarse
 *     `[ui] permission_mode` is used as a fallback. Generate always emits the
 *     compact arrays, so a user-authored `rules` array is preserved verbatim
 *     but not reconciled against them.
 *
 * The coarse `[ui] permission_mode` toggle is kept in sync for backward
 * compatibility with older Grok versions, but only when the config already
 * sets it to `ask` or `always-approve`: `always-approve` only when the config
 * has the all-tools catch-all allow (`"*": { "*": "allow" }`) and no
 * `deny`/`ask` rule, otherwise `ask` (conservative — it is never `always-approve`
 * while any `deny`/`ask` rule exists, so it never contradicts the fine-grained
 * arrays). A missing key is not added, so Grok's own default mode applies. It
 * is a user-level UI setting, so it is only touched in global scope (see
 * below).
 *
 * Both scopes are supported: the adapter syncs the project-level
 * `./.grok/config.toml` (default) and the user-level `~/.grok/config.toml`
 * (with `--global`). Grok documents that "Project configs are limited to MCP
 * servers, plugins, and permission rules, not full user configs"
 * (https://docs.x.ai/build/settings), so the project config carries only the
 * fine-grained `[permission]` rules; the coarse `[ui] permission_mode` UI toggle
 * is written in global scope only. The shared config is merged in
 * place: rulesync owns the `[permission]` `allow`/`deny`/`ask` entries for the
 * tools it models and (in global scope) the `[ui] permission_mode` value, while
 * every other key
 * (e.g. `[mcp_servers]`, `[permission] rules`, `[sandbox]`) and any user-authored
 * entries for tool prefixes rulesync cannot model (e.g. a pattern-only entry such as `src/**`) are preserved.
 * The file is never deleted.
 *
 * In global scope the `grokbuild.toolset` override writes Grok's
 * `[toolset.web_search]` `allowed_domains` / `excluded_domains` and
 * `[toolset.web_fetch]` `allowed_domains` lists. They have no canonical
 * category: `WebSearch(...)` / `WebFetch(...)` rules gate single calls, while
 * these lists bound the domains the tools run under. Only the lists the
 * override states are written, and import reads them back from the user config.
 */
export class GrokbuildPermissions extends ToolPermissions {
  constructor(params: AiFileParams) {
    super({
      ...params,
      fileContent: params.fileContent ?? "",
    });
  }

  static getSettablePaths(_options?: { global?: boolean }): ToolPermissionsSettablePaths {
    // Both project (./.grok/config.toml) and global (~/.grok/config.toml) use
    // the same relative path; the scope is resolved by the outputRoot passed to
    // the processor (mirrors GrokbuildMcp.getSettablePaths).
    return {
      relativeDirPath: GROKBUILD_DIR,
      relativeFilePath: GROKBUILD_CONFIG_FILE_NAME,
    };
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
    global = false,
  }: ToolPermissionsFromFileParams): Promise<GrokbuildPermissions> {
    const paths = GrokbuildPermissions.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const fileContent = (await readFileContentOrNull(filePath)) ?? "";
    return new GrokbuildPermissions({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent,
      validate,
      global,
    });
  }

  static async fromRulesyncPermissions({
    outputRoot = process.cwd(),
    rulesyncPermissions,
    logger,
    global = false,
  }: ToolPermissionsFromRulesyncPermissionsParams): Promise<GrokbuildPermissions> {
    const paths = GrokbuildPermissions.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    // Read without initializing so a dry-run/check does not create the user's
    // config.toml as a side effect (mirrors the Goose adapter).
    const existingContent = (await readFileContentOrNull(filePath)) ?? "";

    let parsed: smolToml.TomlTable;
    try {
      parsed = existingContent.trim() === "" ? {} : smolToml.parse(existingContent);
    } catch (error) {
      throw new Error(
        `Failed to parse existing Grok config.toml at ${filePath}: ${formatError(error)}`,
        { cause: error },
      );
    }

    const config = rulesyncPermissions.getJson();

    // Fine-grained `[permission]` arrays (the high-fidelity surface). rulesync
    // owns the entries for the tools it models; other `[permission]` keys (e.g.
    // verbose `rules`) and user-authored entries for tool prefixes rulesync
    // cannot model (e.g. a pattern-only entry such as `src/**`) are preserved.
    const existingPermission = isRecord(parsed[GROKBUILD_PERMISSION_KEY])
      ? parsed[GROKBUILD_PERMISSION_KEY]
      : {};
    const buckets = buildGrokPermissionArrays(config, existingPermission, logger);
    const permission = {
      ...existingPermission,
      allow: buckets.allow,
      deny: buckets.deny,
      ask: buckets.ask,
    };

    // Coarse `[ui] permission_mode` fallback for older Grok versions. This is a
    // user-level UI toggle, so it is only written to the global config: Grok
    // documents that project configs are limited to MCP servers, plugins, and
    // permission rules — not full user configs — so the fine-grained
    // `[permission]` arrays are the only permission surface written in project
    // scope. In global scope the `ui` key is patched alongside `permission`.
    //
    // The key is only updated when it already holds a mode rulesync derives
    // (`ask` / `always-approve`). It is never added: a missing key means Grok's
    // own default (`auto` in the TUI since 1.0.80, `ask` for `grok -p`), and
    // writing `ask` there would pin the user out of it. `auto` and `default`
    // have no canonical counterpart and are left exactly as they are.
    const existingUi = toRecord(parsed[GROKBUILD_UI_KEY]);
    const uiPatch =
      global && GROKBUILD_DERIVED_PERMISSION_MODES.has(existingUi[GROKBUILD_PERMISSION_MODE_KEY])
        ? {
            [GROKBUILD_UI_KEY]: {
              ...existingUi,
              [GROKBUILD_PERMISSION_MODE_KEY]: deriveGrokPermissionMode(config),
            },
          }
        : {};

    const toolsetPatch = buildGrokToolsetPatch({
      toolset: config.grokbuild?.toolset,
      existingToolset: parsed[GROKBUILD_TOOLSET_KEY],
      global,
      logger,
    });

    return new GrokbuildPermissions({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent: applySharedConfigPatch({
        fileKey: sharedConfigFileKey(paths),
        feature: "permissions",
        existingContent,
        patch: { [GROKBUILD_PERMISSION_KEY]: permission, ...uiPatch, ...toolsetPatch },
        filePath,
      }),
      validate: true,
      global,
    });
  }

  toRulesyncPermissions(): RulesyncPermissions {
    let parsed: smolToml.TomlTable;
    try {
      const content = this.getFileContent();
      parsed = content.trim() === "" ? {} : smolToml.parse(content);
    } catch (error) {
      throw new Error(
        `Failed to parse Grok config.toml content in ${join(this.getRelativeDirPath(), this.getRelativeFilePath())}: ${formatError(error)}`,
        { cause: error },
      );
    }

    const permission = isRecord(parsed[GROKBUILD_PERMISSION_KEY])
      ? parsed[GROKBUILD_PERMISSION_KEY]
      : {};
    const fineGrained = parseGrokPermissionArrays(permission);

    // Prefer the fine-grained `[permission]` arrays when present; fall back to
    // the coarse `[ui] permission_mode` for older configs that have neither.
    const rulesyncConfig: PermissionsConfig = fineGrained
      ? { permission: fineGrained }
      : { permission: { bash: { [CATCH_ALL_PATTERN]: legacyModeAction(parsed) } } };

    // The `[toolset]` domain lists only take effect in the user config, so
    // they are read back in global mode only.
    const toolset = this.global ? collectGrokToolsetDomains(parsed[GROKBUILD_TOOLSET_KEY]) : null;
    if (toolset !== null) {
      rulesyncConfig.grokbuild = { toolset };
    }

    return this.toRulesyncPermissionsDefault({
      fileContent: JSON.stringify(rulesyncConfig, null, 2),
    });
  }
}

/**
 * Build the `[toolset]` patch from the `grokbuild.toolset` override. Only the
 * domain lists the override states are written; every other `[toolset]` key
 * (e.g. `[toolset.bash]`, `web_fetch.proxy_endpoint`) and every list the
 * override leaves out are kept as they are, so a hand-authored list is never
 * removed by a generate that does not mention it. An empty list in the
 * override removes that key from the file instead (an empty `web_fetch`
 * allowlist would otherwise replace Grok's built-in one with nothing). Grok
 * reads `[toolset]` only from the user config, so in project mode the override
 * is skipped with a warning.
 */
function buildGrokToolsetPatch({
  toolset,
  existingToolset,
  global,
  logger,
}: {
  toolset: GrokbuildToolsetOverride | undefined;
  existingToolset: unknown;
  global: boolean;
  logger?: Logger;
}): Record<string, unknown> {
  if (toolset === undefined) return {};
  warnUnsupportedToolsetKeys(toolset, logger);
  const authored = collectGrokToolsetDomains(toolset, { keepEmpty: true });
  if (authored === null) return {};
  if (!global) {
    logger?.warn(
      `Grok Build permissions: 'grokbuild.toolset' was skipped in project mode — Grok reads ` +
        `[toolset] domain lists only from the user config, so run 'generate --global' to write them ` +
        `to ~/.grok/config.toml.`,
    );
    return {};
  }

  const result: Record<string, unknown> = { ...toRecord(existingToolset) };
  for (const [table, lists] of Object.entries(authored)) {
    const merged: Record<string, unknown> = { ...toRecord(result[table]) };
    for (const [key, value] of Object.entries(toRecord(lists))) {
      if (isStringArray(value) && value.length === 0) delete merged[key];
      else merged[key] = value;
    }
    result[table] = merged;
  }

  // Check what is actually written, so a list kept from the existing file
  // counts too.
  const webSearch = toRecord(result.web_search);
  const allowed = isStringArray(webSearch.allowed_domains) ? webSearch.allowed_domains : [];
  const excluded = isStringArray(webSearch.excluded_domains) ? webSearch.excluded_domains : [];
  if (allowed.length > 0 && excluded.length > 0) {
    logger?.warn(
      `Grok Build permissions: [toolset.web_search] in ~/.grok/config.toml would set both ` +
        `'allowed_domains' and 'excluded_domains'; Grok treats them as mutually exclusive, keeps ` +
        `the allowlist and drops the blocklist. Set the unwanted list to [] in ` +
        `'grokbuild.toolset.web_search' to remove it.`,
    );
  }
  if (allowed.length > GROKBUILD_WEB_SEARCH_ALLOWED_DOMAINS_MAX) {
    logger?.warn(
      `Grok Build permissions: [toolset.web_search] 'allowed_domains' lists ` +
        `${allowed.length} domains, but Grok accepts at most ` +
        `${GROKBUILD_WEB_SEARCH_ALLOWED_DOMAINS_MAX}.`,
    );
  }
  return { [GROKBUILD_TOOLSET_KEY]: result };
}

/**
 * Warn about keys under `grokbuild.toolset` that Rulesync does not write (the
 * schema is loose, so a misspelled list would otherwise be dropped silently).
 */
function warnUnsupportedToolsetKeys(toolset: GrokbuildToolsetOverride, logger?: Logger): void {
  if (!logger) return;
  const supported: Record<string, readonly string[]> = GROKBUILD_TOOLSET_DOMAIN_KEYS;
  const ignored: string[] = [];
  for (const [table, value] of Object.entries(toolset)) {
    const keys = Object.hasOwn(supported, table) ? supported[table] : undefined;
    if (keys === undefined) {
      ignored.push(table);
      continue;
    }
    for (const key of Object.keys(toRecord(value))) {
      if (!keys.includes(key)) ignored.push(`${table}.${key}`);
    }
  }
  if (ignored.length === 0) return;
  logger.warn(
    `Grok Build permissions: 'grokbuild.toolset' only writes web_search.allowed_domains, ` +
      `web_search.excluded_domains and web_fetch.allowed_domains; ignored: ${ignored.join(", ")}.`,
  );
}

/**
 * Pick the domain lists Rulesync manages out of a `[toolset]` table (or the
 * `grokbuild.toolset` override, which has the same shape). Returns `null` when
 * none is set, so callers can leave the key out entirely. Empty lists are kept
 * only with `keepEmpty` (generate reads them as "remove this list"); import
 * leaves them out, since Grok reads an empty list as unset.
 */
function collectGrokToolsetDomains(
  toolset: unknown,
  { keepEmpty = false }: { keepEmpty?: boolean } = {},
): GrokbuildToolsetOverride | null {
  const source = toRecord(toolset);
  const result: Record<string, Record<string, string[]>> = {};
  for (const [table, keys] of Object.entries(GROKBUILD_TOOLSET_DOMAIN_KEYS)) {
    const tableValue = toRecord(source[table]);
    const lists: Record<string, string[]> = {};
    for (const key of keys) {
      const value = tableValue[key];
      if (isStringArray(value) && (keepEmpty || value.length > 0)) lists[key] = value;
    }
    if (Object.keys(lists).length > 0) result[table] = lists;
  }
  return Object.keys(result).length > 0 ? result : null;
}

/**
 * Collect user-authored entries from an existing `[permission]` array whose
 * tool prefix rulesync cannot model (e.g. a pattern-only entry such as `src/**`). Such entries are
 * preserved verbatim so replacing the arrays does not silently drop them
 * (mirrors the Cursor adapter's preservation of unmanaged types).
 */
function unmanagedEntries(existingPermission: Record<string, unknown>, key: string): string[] {
  const arr = isStringArray(existingPermission[key]) ? existingPermission[key] : [];
  return arr.filter((entry) => parseGrokEntry(entry) === null);
}

/**
 * Bucket canonical rules into Grok's `[permission]` allow/deny/ask arrays of
 * Claude-style entries, resolving collapse collisions via `deny > ask > allow`.
 * Categories Grok cannot express are skipped (with a warning when they carry a
 * `deny` rule); entries the user authored for tools rulesync cannot model are
 * preserved from `existingPermission`.
 */
function buildGrokPermissionArrays(
  config: PermissionsConfig,
  existingPermission: Record<string, unknown>,
  logger?: Logger,
): { allow: string[]; deny: string[]; ask: string[] } {
  // Map each managed entry to a single action; on collision keep the strictest
  // (and warn), so no entry ends up contradictorily in two arrays.
  const ranked = new Map<string, PermissionAction>();
  for (const [category, rules] of Object.entries(
    honorAllToolsRestrictions({
      permission: config.permission,
      toolLabel: "Grok Build",
      logger,
      writesAllToolsCatchAll: true,
    }),
  )) {
    for (const [pattern, action] of Object.entries(rules)) {
      const entry = buildGrokEntry(category, pattern);
      if (entry === null) {
        if (category === ALL_TOOLS_PERMISSION_CATEGORY) {
          logger?.warn(
            `Grok Build permissions: skipping the all-tools '*' rule '${pattern}' — Grok's bare '*' ` +
              `rule takes no pattern. Write it under the categories it is meant for ` +
              `(for example 'bash' or 'read').`,
          );
          continue;
        }
        if (action === "deny" && logger) {
          logger.warn(
            `Grok Build has no permission tool for the '${category}' category; ` +
              `its 'deny' rule could not be represented and was skipped.`,
          );
        }
        continue;
      }
      const existing = ranked.get(entry);
      if (existing !== undefined && existing !== action) {
        logger?.warn(
          `Grok permission entry '${entry}' received conflicting actions ` +
            `('${existing}' and '${action}'); keeping the stricter one (deny > ask > allow).`,
        );
      }
      if (isStricterAction({ action, existing })) {
        ranked.set(entry, action);
      }
    }
  }

  warnRemovedAllToolsRestrictions({ existingPermission, ranked, logger });
  warnEntriesShadowedByAllTools({ ranked, logger });

  const allow = unmanagedEntries(existingPermission, "allow");
  const deny = unmanagedEntries(existingPermission, "deny");
  const ask = unmanagedEntries(existingPermission, "ask");
  for (const [entry, action] of ranked) {
    if (action === "allow") allow.push(entry);
    else if (action === "deny") deny.push(entry);
    else ask.push(entry);
  }

  return { allow: uniq(allow.toSorted()), deny: uniq(deny.toSorted()), ask: uniq(ask.toSorted()) };
}

/**
 * Warn when generate drops an existing bare `*` `deny`/`ask` entry without
 * writing an equally strict one back. Such an entry is Rulesync-owned (it maps
 * to the all-tools `*` category), so a config without a matching canonical
 * rule removes it — which silently lifts a restriction on every tool.
 */
function warnRemovedAllToolsRestrictions({
  existingPermission,
  ranked,
  logger,
}: {
  existingPermission: Record<string, unknown>;
  ranked: ReadonlyMap<string, PermissionAction>;
  logger?: Logger;
}): void {
  if (!logger) return;
  const generated = ranked.get(GROK_ALL_TOOLS_ENTRY);
  const restricting: PermissionAction[] = ["deny", "ask"];
  for (const action of restricting) {
    const entries = existingPermission[action];
    if (!isStringArray(entries)) continue;
    const hadAllTools = entries.some(
      (entry) => parseGrokEntry(entry)?.category === ALL_TOOLS_PERMISSION_CATEGORY,
    );
    if (!hadAllTools) continue;
    if (
      generated !== undefined &&
      PERMISSION_ACTION_PRIORITY[generated] >= PERMISSION_ACTION_PRIORITY[action]
    ) {
      continue;
    }
    logger.warn(
      `Grok Build permissions: removing the existing bare '*' entry from the '${action}' array — ` +
        `Rulesync now manages it through the all-tools '*' category, and the canonical config ` +
        `has no '*' '${action}' rule. Add "*": { "*": "${action}" } to keep restricting every tool.`,
    );
  }
}

/**
 * Warn about entries that a bare `*` `deny`/`ask` makes ineffective: Grok
 * evaluates by severity (`deny > ask > allow`), so a specific `allow` (and,
 * under a `*` deny, a specific `ask`) never takes effect next to it. Shell
 * rules are already folded by `honorAllToolsRestrictions`, so this covers the other
 * tools.
 */
function warnEntriesShadowedByAllTools({
  ranked,
  logger,
}: {
  ranked: ReadonlyMap<string, PermissionAction>;
  logger?: Logger;
}): void {
  if (!logger) return;
  const allTools = ranked.get(GROK_ALL_TOOLS_ENTRY);
  if (allTools === undefined || allTools === "allow") return;
  const shadowed = [...ranked]
    .filter(
      ([entry, action]) =>
        entry !== GROK_ALL_TOOLS_ENTRY &&
        PERMISSION_ACTION_PRIORITY[action] < PERMISSION_ACTION_PRIORITY[allTools],
    )
    .map(([entry]) => entry)
    .toSorted();
  if (shadowed.length === 0) return;
  logger.warn(
    `Grok Build permissions: the bare '*' '${allTools}' rule applies to every tool, and Grok ` +
      `evaluates deny > ask > allow, so these less strict entries never take effect: ` +
      `${shadowed.join(", ")}.`,
  );
}

/**
 * Parse Grok's `[permission]` section back into a canonical permission map,
 * reading both supported forms: the compact `allow`/`deny`/`ask` arrays of
 * Claude-style entries and the verbose `[[permission.rules]]` tables
 * (`{ action, tool, pattern }`). Returns `null` only when neither form carries
 * any rule, so the caller can fall back to the coarse `permission_mode`.
 * Precedence `deny > ask > allow` is applied across both forms, so a tool
 * described more than once resolves to the strictest action.
 */
function parseGrokPermissionArrays(
  permission: Record<string, unknown>,
): Record<string, Record<string, PermissionAction>> | null {
  const allow = isStringArray(permission.allow) ? permission.allow : undefined;
  const deny = isStringArray(permission.deny) ? permission.deny : undefined;
  const ask = isStringArray(permission.ask) ? permission.ask : undefined;
  const rules = Array.isArray(permission[GROKBUILD_PERMISSION_RULES_KEY])
    ? permission[GROKBUILD_PERMISSION_RULES_KEY]
    : undefined;
  // Treat absent *and* all-empty forms as "no fine-grained rules" so the
  // coarse `permission_mode` fallback still applies (a freshly generated
  // empty config writes empty arrays alongside the mode). A non-empty `rules`
  // array counts even if none of its entries turn out to be parseable, so a
  // verbose-form config is never mistaken for a config with no rules at all.
  const total =
    (allow?.length ?? 0) + (deny?.length ?? 0) + (ask?.length ?? 0) + (rules?.length ?? 0);
  if (total === 0) {
    return null;
  }

  const result: Record<string, Record<string, PermissionAction>> = {};
  const record = ({
    category,
    pattern,
    action,
  }: {
    category: string;
    pattern: string;
    action: PermissionAction;
  }) => {
    const bucket = getOrCreateOwn({ record: result, key: category, create: () => ({}) });
    const existing = lookupOwn({ record: bucket, key: pattern });
    // Strictest wins across both forms (deny > ask > allow), independent of the
    // order the two sources are read in.
    if (isStricterAction({ action, existing })) {
      bucket[pattern] = action;
    }
  };

  const applyEntries = (entries: string[] | undefined, action: PermissionAction) => {
    for (const entry of entries ?? []) {
      const parsed = parseGrokEntry(entry);
      if (parsed === null) continue;
      record({ ...parsed, action });
    }
  };
  applyEntries(allow, "allow");
  applyEntries(ask, "ask");
  applyEntries(deny, "deny");

  for (const rule of rules ?? []) {
    const parsed = parseGrokRule(rule);
    if (parsed === null) continue;
    record(parsed);
  }

  return result;
}

/**
 * Legacy coarse fallback: map `[ui] permission_mode` to a canonical action.
 * `always-approve` ⇒ `allow`; anything else (including a missing mode) ⇒ `ask`.
 * A missing mode now means Grok's own default (`auto` in the TUI since 1.0.80),
 * which has no canonical counterpart, so the narrower `ask` reading is kept.
 */
function legacyModeAction(parsed: smolToml.TomlTable): PermissionAction {
  const ui = toRecord(parsed[GROKBUILD_UI_KEY]);
  return ui[GROKBUILD_PERMISSION_MODE_KEY] === "always-approve" ? "allow" : "ask";
}

/**
 * Collapse a rulesync permissions config into Grok's single coarse mode.
 * `always-approve` lets every tool run without a prompt, so it is derived only
 * from a true catch-all allow — the all-tools rule `"*": { "*": "allow" }` —
 * with no `deny`/`ask` rule anywhere. Narrow allows (e.g. `bash: { "git *":
 * "allow" }`, or even `bash: { "*": "allow" }`) never widen into it; they and
 * an empty config map to `ask`.
 */
function deriveGrokPermissionMode(config: PermissionsConfig): GrokPermissionMode {
  for (const rules of Object.values(config.permission)) {
    for (const action of Object.values(rules)) {
      if (action === "deny" || action === "ask") {
        return "ask";
      }
    }
  }

  const allTools = lookupOwn({
    record: config.permission,
    key: ALL_TOOLS_PERMISSION_CATEGORY,
  });
  const hasCatchAllAllow =
    allTools !== undefined && lookupOwn({ record: allTools, key: CATCH_ALL_PATTERN }) === "allow";
  return hasCatchAllAllow ? "always-approve" : "ask";
}
