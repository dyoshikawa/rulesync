import { join } from "node:path";

import * as smolToml from "smol-toml";

import { MAKI_PERMISSIONS_FILE_NAME, makiConfigDir } from "../../constants/maki-paths.js";
import type { AiFileParams } from "../../types/ai-file.js";
import type { PermissionAction, PermissionsConfig } from "../../types/permissions.js";
import { uniq } from "../../utils/array.js";
import { readFileContentOrNull } from "../../utils/file.js";
import { type Logger, warnWithFallback } from "../../utils/logger.js";
import { isPrototypePollutionKey } from "../../utils/prototype-pollution.js";
import { isRecord, isStringArray } from "../../utils/type-guards.js";
import { isValidMakiServerName, parseMakiToml } from "../mcp/maki-mcp.js";
import { RulesyncPermissions } from "./rulesync-permissions.js";
import { honorAllToolsRestrictions, withholdAllowsShadowedByAsks } from "./shadowed-allows.js";
import {
  ALL_TOOLS_PERMISSION_CATEGORY,
  CATCH_ALL_PATTERN,
  MCP_CATEGORY_PREFIX,
  SHELL_PERMISSION_CATEGORY,
} from "./shell-command-categories.js";
import {
  ToolPermissions,
  type ToolPermissionsFromFileParams,
  type ToolPermissionsFromRulesyncPermissionsParams,
  type ToolPermissionsSettablePaths,
} from "./tool-permissions.js";

type Permission = PermissionsConfig["permission"];

const TOOL_LABEL = "Maki";

/**
 * Canonical categories with a Maki tool section of the same name, whose scope
 * is the string the canonical patterns already describe: the command line for
 * `bash`, the URL for `webfetch` and the query for `websearch`.
 */
const MAKI_MAPPED_CATEGORIES: ReadonlySet<string> = new Set([
  SHELL_PERMISSION_CATEGORY,
  "webfetch",
  "websearch",
]);

/** The key of Maki's per-server MCP tables (`[mcp.<server>]`). */
const MAKI_MCP_SECTION_KEY = "mcp";

/** Maki's `default` values, keyed by canonical action. */
const MAKI_DEFAULT_BY_ACTION: Record<PermissionAction, string> = {
  allow: "allow",
  deny: "deny",
  ask: "prompt",
};

const ACTION_BY_MAKI_DEFAULT: Record<string, PermissionAction> = {
  allow: "allow",
  deny: "deny",
  prompt: "ask",
};

/**
 * Maki's file-writing tools. Each is pre-allowed inside the working directory,
 * so a top-level `default = "deny"` alone does not stop them; an all-tools
 * catch-all deny therefore also writes `deny = ["*"]` to each of them.
 */
const MAKI_WRITE_TOOL_SECTIONS: readonly string[] = [
  "write",
  "edit",
  "multiedit",
  "edit_lines",
  "insert_lines",
];

/** Canonical categories whose catch-all `deny` maps to the write tools' `deny = ["*"]`. */
const WRITE_CATEGORIES: ReadonlySet<string> = new Set(["edit", "write"]);

/** Maki's MCP tool names (`^[a-zA-Z0-9_-]{1,64}$`). */
const MAKI_MCP_TOOL_NAME_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;

type MakiSection = {
  default?: string;
  allow?: string[];
  deny?: string[];
};

/** Split `mcp__<server>__<tool>` into its server and tool, if well formed. */
function splitMcpCategory(category: string): { server: string; tool: string } | undefined {
  const rest = category.slice(MCP_CATEGORY_PREFIX.length);
  const separator = rest.indexOf("__");
  if (separator <= 0) return undefined;
  const server = rest.slice(0, separator);
  const tool = rest.slice(separator + 2);
  if (tool === "" || !isValidMakiServerName(server)) return undefined;
  return { server, tool };
}

function sectionOf(sections: Map<string, MakiSection>, key: string): MakiSection {
  const existing = sections.get(key);
  if (existing) return existing;
  const created: MakiSection = {};
  sections.set(key, created);
  return created;
}

function pushPattern(section: MakiSection, key: "allow" | "deny", pattern: string): void {
  section[key] = uniq([...(section[key] ?? []), pattern]);
}

function toTomlSection(section: MakiSection): Record<string, unknown> {
  const table: Record<string, unknown> = {};
  if (section.default !== undefined) table.default = section.default;
  if (section.allow && section.allow.length > 0) table.allow = section.allow;
  if (section.deny && section.deny.length > 0) table.deny = section.deny;
  return table;
}

/** The tables a conversion produces, plus what it skipped for the warnings. */
type MakiConversion = {
  global: boolean;
  topLevelDefault?: string;
  ownsTopLevelDefault: boolean;
  /** Whether the all-tools `*` category is declared at all. */
  ownsAllToolsCategory: boolean;
  /** Whether the all-tools category carries a catch-all `deny`. */
  denyAllWrites: boolean;
  /**
   * Whether a restriction Maki cannot write sits beside the top-level default
   * (a pattern-specific `ask` / `deny` under `*`, or an `ask` / `deny` in a
   * category without a Maki table), so a top-level allow must not stand.
   */
  restrictedBesideTopLevel: boolean;
  /** Whether a write-tool `deny = ["*"]` entry is managed (`*`, `edit` or `write` declared). */
  ownsWriteToolsCatchAll: boolean;
  /** The canonical config declares `bash`, so rulesync owns the `[bash]` table. */
  ownsBash: boolean;
  /** All-tools denies merged into a `[bash]` table rulesync does not own. */
  bashMergeDeny: string[];
  /** An all-tools ask covers shell commands in a `[bash]` table rulesync does not own. */
  bashMergeAsk: boolean;
  /** The existing file's top-level and per-table defaults, for inherited allows. */
  existingTopLevelDefault?: string;
  existingDefaultOf: (key: string) => string | undefined;
  /** Set when `[bash]` (not owned) must switch an allow default to prompt. */
  bashMergePrompt: boolean;
  sections: Map<string, MakiSection>;
  mcpServers: Map<string, MakiSection>;
  /** Tables (`bash`, `mcp.<server>`) holding an `ask` Maki cannot write. */
  tablesWithSkippedAsks: Set<string>;
  downgradedDefaults: string[];
  skippedAsks: string[];
  skippedProjectAllowDefaults: string[];
  skippedCategories: string[];
  skippedMcpRules: string[];
};

/**
 * Set a catch-all `default`, except `allow` in a project file, which Maki
 * ignores.
 */
function setDefault({
  state,
  target,
  action,
  label,
}: {
  state: MakiConversion;
  target: MakiSection;
  action: PermissionAction;
  label: string;
}): void {
  if (action === "allow" && !state.global) {
    state.skippedProjectAllowDefaults.push(label);
    return;
  }
  target.default = MAKI_DEFAULT_BY_ACTION[action];
}

function applyAllToolsCategory(
  state: MakiConversion,
  rules: Record<string, PermissionAction>,
): void {
  state.ownsAllToolsCategory = true;
  for (const [pattern, action] of Object.entries(rules)) {
    if (pattern === CATCH_ALL_PATTERN) {
      state.ownsTopLevelDefault = true;
      const holder: MakiSection = {};
      setDefault({ state, target: holder, action, label: '"*" (top-level default)' });
      state.topLevelDefault = holder.default;
      if (action === "deny") state.denyAllWrites = true;
      continue;
    }
    if (action === "allow") {
      // Not carried: no single Maki table stands for every tool.
      continue;
    }
    state.restrictedBesideTopLevel = true;
    if (action === "deny") {
      // A deny under `*` covers shell commands too. Without a canonical `bash`
      // category the `[bash]` table belongs to the user, so it is merged in.
      if (state.ownsBash) {
        pushPattern(sectionOf(state.sections, SHELL_PERMISSION_CATEGORY), "deny", pattern);
      } else {
        state.bashMergeDeny.push(pattern);
      }
    } else {
      // The ask covers shell commands too; the allows it overlaps are
      // withheld, and the `[bash]` default must not auto-approve it.
      if (state.ownsBash) {
        state.tablesWithSkippedAsks.add(SHELL_PERMISSION_CATEGORY);
      } else {
        state.bashMergeAsk = true;
      }
      state.skippedAsks.push(`*: ${pattern}`);
    }
  }
}

function applyMappedCategory(
  state: MakiConversion,
  category: string,
  rules: Record<string, PermissionAction>,
): void {
  const section = sectionOf(state.sections, category);
  for (const [pattern, action] of Object.entries(rules)) {
    if (isPrototypePollutionKey(pattern)) continue;
    if (pattern === CATCH_ALL_PATTERN) {
      setDefault({ state, target: section, action, label: `"${category}"` });
    } else if (action === "ask") {
      state.skippedAsks.push(`${category}: ${pattern}`);
      state.tablesWithSkippedAsks.add(category);
    } else {
      pushPattern(section, action, pattern);
    }
  }
}

function applyMcpCategory(
  state: MakiConversion,
  category: string,
  rules: Record<string, PermissionAction>,
): void {
  const parsed = splitMcpCategory(category);
  if (
    parsed === undefined ||
    (parsed.tool !== CATCH_ALL_PATTERN && !MAKI_MCP_TOOL_NAME_PATTERN.test(parsed.tool))
  ) {
    state.skippedCategories.push(category);
    return;
  }
  const server = sectionOf(state.mcpServers, parsed.server);
  for (const [pattern, action] of Object.entries(rules)) {
    if (pattern !== CATCH_ALL_PATTERN) {
      // Maki matches MCP rules by tool name only, never by argument. An
      // argument-specific ask or deny still restricts the tool, so the
      // server's default must not auto-approve it.
      state.skippedMcpRules.push(`${category}: ${pattern}`);
      if (action !== "allow") {
        state.tablesWithSkippedAsks.add(`${MAKI_MCP_SECTION_KEY}.${parsed.server}`);
      }
    } else if (parsed.tool === CATCH_ALL_PATTERN) {
      setDefault({ state, target: server, action, label: `"${category}"` });
    } else if (action === "ask") {
      state.skippedAsks.push(category);
      state.tablesWithSkippedAsks.add(`${MAKI_MCP_SECTION_KEY}.${parsed.server}`);
    } else {
      pushPattern(server, action, parsed.tool);
    }
  }
}

/**
 * Keep every skipped `ask` prompting. Maki resolves an input no rule matches
 * through the table's `default`, then the top-level `default`, so a catch-all
 * allow at either level would auto-approve it: such a table gets an explicit
 * `default = "prompt"` instead. A top-level allow is downgraded the same way
 * when the all-tools category also restricts a pattern, since that pattern may
 * name an input of a tool without a table of its own.
 */
function keepSkippedAsksPrompting(state: MakiConversion): void {
  const effectiveTopLevel = (): string | undefined =>
    state.ownsTopLevelDefault ? state.topLevelDefault : state.existingTopLevelDefault;
  if (state.restrictedBesideTopLevel && effectiveTopLevel() === "allow") {
    state.topLevelDefault = MAKI_DEFAULT_BY_ACTION.ask;
    state.ownsTopLevelDefault = true;
    state.downgradedDefaults.push('"*" (top-level default)');
  }
  for (const key of state.tablesWithSkippedAsks) {
    const isMcp = key.startsWith(`${MAKI_MCP_SECTION_KEY}.`);
    const table = isMcp
      ? state.mcpServers.get(key.slice(MAKI_MCP_SECTION_KEY.length + 1))
      : state.sections.get(key);
    if (table === undefined) continue;
    if ((table.default ?? effectiveTopLevel()) === "allow") {
      table.default = MAKI_DEFAULT_BY_ACTION.ask;
      state.downgradedDefaults.push(`[${key}]`);
    }
  }
  if (
    state.bashMergeAsk &&
    (state.existingDefaultOf(SHELL_PERMISSION_CATEGORY) ?? effectiveTopLevel()) === "allow"
  ) {
    state.bashMergePrompt = true;
    state.downgradedDefaults.push(`[${SHELL_PERMISSION_CATEGORY}]`);
  }
}

/**
 * A category without a Maki table. A catch-all `deny` on `edit` / `write` is
 * written as the write tools' `deny = ["*"]`; any other `ask` or `deny` there
 * cannot be written, so it keeps a top-level allow from standing.
 */
function applyUnmappedCategory(
  state: MakiConversion,
  category: string,
  rules: Record<string, PermissionAction>,
): void {
  const isWriteCategory = WRITE_CATEGORIES.has(category);
  if (isWriteCategory) state.ownsWriteToolsCatchAll = true;
  let skipped = false;
  for (const [pattern, action] of Object.entries(rules)) {
    if (isWriteCategory && pattern === CATCH_ALL_PATTERN && action === "deny") {
      state.denyAllWrites = true;
      continue;
    }
    skipped = true;
    if (action !== "allow") state.restrictedBesideTopLevel = true;
  }
  if (skipped) state.skippedCategories.push(category);
}

function warnAboutSkippedRules(state: MakiConversion, logger?: Logger): void {
  if (state.skippedAsks.length > 0) {
    warnWithFallback(
      logger,
      `${TOOL_LABEL} permissions have no per-pattern "ask"; skipping ${state.skippedAsks.join(", ")}. ` +
        "Maki prompts for such an input through the table's default, so no allow that overlaps it is written.",
    );
  }
  if (state.downgradedDefaults.length > 0) {
    warnWithFallback(
      logger,
      `${TOOL_LABEL}: writing default = "prompt" instead of the catch-all allow for ${state.downgradedDefaults.join(", ")}, ` +
        'so the allow cannot auto-approve the inputs an "ask" (or a restriction under "*") covers.',
    );
  }
  if (state.denyAllWrites) {
    warnWithFallback(
      logger,
      `${TOOL_LABEL}: the catch-all deny is written as deny = ["*"] to ${MAKI_WRITE_TOOL_SECTIONS.join(", ")}, ` +
        "which Maki pre-allows inside the working directory. read, glob and grep bypass Maki's permission manager, " +
        "so they stay allowed; disable the read plugin in init.lua to block them.",
    );
  }
  if (state.skippedProjectAllowDefaults.length > 0) {
    warnWithFallback(
      logger,
      `${TOOL_LABEL} ignores default = "allow" in a project permissions.toml; skipping the catch-all ` +
        `allow of ${state.skippedProjectAllowDefaults.join(", ")}. Generate with --global to write it to the user file.`,
    );
  }
  if (state.skippedMcpRules.length > 0) {
    warnWithFallback(
      logger,
      `${TOOL_LABEL} matches MCP permissions by tool name only; skipping the argument-specific rule(s) ${state.skippedMcpRules.join(", ")}.`,
    );
  }
  if (state.skippedCategories.length > 0) {
    warnWithFallback(
      logger,
      `${TOOL_LABEL} permissions cannot express ${state.skippedCategories.length === 1 ? "the category" : "the categories"} ` +
        `${state.skippedCategories.join(", ")} (only bash, webfetch, websearch, mcp__<server>__<tool>, the all-tools "*" ` +
        'default and a catch-all edit/write deny are mapped); skipping them. Their "ask" and "deny" rules keep a ' +
        'top-level catch-all allow from being written (it becomes default = "prompt").',
    );
  }
}

/**
 * Convert the canonical permission block to the Maki tables rulesync owns.
 *
 * - `bash`, `webfetch` and `websearch` map to the `[bash]`, `[webfetch]` and
 *   `[websearch]` sections: `allow` / `deny` patterns go into the `allow` /
 *   `deny` arrays, and a catch-all `*` rule becomes the section's `default`
 *   (`ask` is spelled `prompt`).
 * - A catch-all `*` rule of the all-tools `*` category becomes the top-level
 *   `default`; a catch-all `deny` is also written as `deny = ["*"]` to the
 *   write tools, which Maki pre-allows inside the working directory. A
 *   pattern-specific `deny` there also covers shell commands, so it is added
 *   to `[bash].deny`.
 * - `mcp__<server>__<tool>` categories with a `*` rule map to the
 *   `[mcp.<server>]` tables: the tool name goes into `allow` / `deny`, and a
 *   `mcp__<server>__*` rule becomes the server's `default`.
 *
 * Maki has no per-pattern `ask` (nor an `ask` on a single MCP tool), so such
 * a rule is skipped: any `allow` it overlaps is withheld, and a table whose
 * own or inherited top-level `default` would allow the input gets
 * `default = "prompt"`, so the input keeps prompting. A project file cannot set `default = "allow"` (Maki
 * ignores it), so that rule is skipped with a warning outside `--global`.
 * Other categories (`read`, `edit`, `write`, ...) are skipped with a warning:
 * Maki's read tools skip its permission manager, and its write tools match
 * absolute paths, which canonical project-relative globs do not describe.
 *
 * @see https://maki.sh/docs/permissions/
 */
export function convertToMakiPermissions({
  permission,
  global,
  logger,
  existingDocument = {},
}: {
  permission: Permission;
  global: boolean;
  logger?: Logger;
  /** The current file, whose defaults an unowned table inherits. */
  existingDocument?: Record<string, unknown>;
}): {
  topLevelDefault?: string;
  ownsTopLevelDefault: boolean;
  ownsWriteToolsCatchAll: boolean;
  denyAllWrites: boolean;
  bashMerge: { deny: string[]; prompt: boolean };
  sections: Map<string, MakiSection>;
  mcpServers: Map<string, MakiSection>;
} {
  const honored = withholdAllowsShadowedByAsks({
    permission: honorAllToolsRestrictions({
      permission,
      toolLabel: TOOL_LABEL,
      logger,
      writesAllToolsCatchAll: true,
    }),
    toolLabel: TOOL_LABEL,
    logger,
    // A catch-all `*` ask is written as the table's `default = "prompt"`, except
    // on a single MCP tool, which Maki can only allow or deny by name. That
    // tool's server catch-all allow is handled by `keepSkippedAsksPrompting`.
    isSkippedAsk: ({ category, pattern }) =>
      pattern !== CATCH_ALL_PATTERN ||
      (category.startsWith(MCP_CATEGORY_PREFIX) &&
        splitMcpCategory(category)?.tool !== CATCH_ALL_PATTERN),
  });

  const existingTopLevelDefault =
    typeof existingDocument.default === "string" ? existingDocument.default : undefined;
  const existingMcp = isRecord(existingDocument[MAKI_MCP_SECTION_KEY])
    ? existingDocument[MAKI_MCP_SECTION_KEY]
    : {};
  const state: MakiConversion = {
    global,
    ownsTopLevelDefault: false,
    ownsAllToolsCategory: false,
    denyAllWrites: false,
    restrictedBesideTopLevel: false,
    ownsWriteToolsCatchAll: false,
    ownsBash: Object.hasOwn(permission, SHELL_PERMISSION_CATEGORY),
    bashMergeDeny: [],
    bashMergeAsk: false,
    bashMergePrompt: false,
    existingTopLevelDefault,
    existingDefaultOf: (key) => {
      const table = key.startsWith(`${MAKI_MCP_SECTION_KEY}.`)
        ? existingMcp[key.slice(MAKI_MCP_SECTION_KEY.length + 1)]
        : existingDocument[key];
      return isRecord(table) && typeof table.default === "string" ? table.default : undefined;
    },
    sections: new Map(),
    mcpServers: new Map(),
    tablesWithSkippedAsks: new Set(),
    downgradedDefaults: [],
    skippedAsks: [],
    skippedProjectAllowDefaults: [],
    skippedCategories: [],
    skippedMcpRules: [],
  };

  for (const [category, rules] of Object.entries(honored)) {
    if (isPrototypePollutionKey(category)) continue;
    if (category === ALL_TOOLS_PERMISSION_CATEGORY) {
      applyAllToolsCategory(state, rules);
    } else if (MAKI_MAPPED_CATEGORIES.has(category)) {
      applyMappedCategory(state, category, rules);
    } else if (category.startsWith(MCP_CATEGORY_PREFIX)) {
      applyMcpCategory(state, category, rules);
    } else {
      applyUnmappedCategory(state, category, rules);
    }
  }
  if (state.ownsAllToolsCategory) state.ownsWriteToolsCatchAll = true;

  keepSkippedAsksPrompting(state);
  warnAboutSkippedRules(state, logger);

  return {
    topLevelDefault: state.topLevelDefault,
    ownsTopLevelDefault: state.ownsTopLevelDefault,
    ownsWriteToolsCatchAll: state.ownsWriteToolsCatchAll,
    denyAllWrites: state.denyAllWrites,
    bashMerge: { deny: state.bashMergeDeny, prompt: state.bashMergePrompt },
    sections: state.sections,
    mcpServers: state.mcpServers,
  };
}

/**
 * The canonical action of a Maki `default`. Maki ignores `default = "allow"`
 * in a project file, so importing it there would grant other targets what
 * Maki never did: it is dropped and reported through `ignored`.
 */
function readDefault({
  value,
  label,
  global,
  ignored,
}: {
  value: unknown;
  label: string;
  global: boolean;
  ignored: string[];
}): PermissionAction | undefined {
  const action = typeof value === "string" ? ACTION_BY_MAKI_DEFAULT[value] : undefined;
  if (action === "allow" && !global) {
    ignored.push(label);
    return undefined;
  }
  return action;
}

function readSectionRules({
  section,
  label,
  global,
  ignored,
}: {
  section: unknown;
  label: string;
  global: boolean;
  ignored: string[];
}): Record<string, PermissionAction> {
  const rules: Record<string, PermissionAction> = {};
  if (!isRecord(section)) return rules;
  const defaultAction = readDefault({ value: section.default, label, global, ignored });
  if (section.allow === true) {
    rules[CATCH_ALL_PATTERN] = "allow";
  } else if (defaultAction) {
    rules[CATCH_ALL_PATTERN] = defaultAction;
  }
  if (isStringArray(section.allow)) {
    for (const pattern of section.allow) {
      if (pattern.trim() === "" || isPrototypePollutionKey(pattern)) continue;
      rules[pattern] = "allow";
    }
  }
  // Maki checks deny before allow, so a pattern in both lists is a deny.
  if (isStringArray(section.deny)) {
    for (const pattern of section.deny) {
      if (pattern.trim() === "" || isPrototypePollutionKey(pattern)) continue;
      rules[pattern] = "deny";
    }
  }
  return rules;
}

/**
 * Convert the Maki tables rulesync maps back to a canonical permission block.
 * In a project file, `default = "allow"` (top-level, per tool or per MCP
 * server) is dropped with a warning, since Maki ignores it there.
 */
export function convertFromMakiPermissions({
  document,
  global = false,
  logger,
}: {
  document: Record<string, unknown>;
  global?: boolean;
  logger?: Logger;
}): Permission {
  const permission: Permission = {};
  const ignored: string[] = [];
  const topLevelDefault = readDefault({
    value: document.default,
    label: "the top-level default",
    global,
    ignored,
  });
  if (topLevelDefault) {
    permission[ALL_TOOLS_PERMISSION_CATEGORY] = { [CATCH_ALL_PATTERN]: topLevelDefault };
  }
  for (const category of MAKI_MAPPED_CATEGORIES) {
    const rules = readSectionRules({
      section: document[category],
      label: `[${category}]`,
      global,
      ignored,
    });
    if (Object.keys(rules).length > 0) permission[category] = rules;
  }
  const mcp = document[MAKI_MCP_SECTION_KEY];
  if (isRecord(mcp)) {
    for (const [server, section] of Object.entries(mcp)) {
      if (isPrototypePollutionKey(server) || !isValidMakiServerName(server) || !isRecord(section)) {
        continue;
      }
      const rules = readSectionRules({
        section,
        label: `[${MAKI_MCP_SECTION_KEY}.${server}]`,
        global,
        ignored,
      });
      for (const [tool, action] of Object.entries(rules)) {
        if (tool !== CATCH_ALL_PATTERN && !MAKI_MCP_TOOL_NAME_PATTERN.test(tool)) continue;
        permission[`${MCP_CATEGORY_PREFIX}${server}__${tool}`] = { [CATCH_ALL_PATTERN]: action };
      }
    }
  }
  if (ignored.length > 0) {
    warnWithFallback(
      logger,
      `${TOOL_LABEL} ignores default = "allow" in a project permissions.toml; not importing it for ${ignored.join(", ")}.`,
    );
  }
  return permission;
}

/**
 * Write or retract the `"*"` entry of each write tool's `deny` list for the
 * all-tools catch-all deny. Only that entry is owned: the rest of the table
 * (an allow list saved by Maki's prompt, other deny patterns) is kept.
 */
function applyWriteToolsDenyAll({
  document,
  denyAllWrites,
  logger,
}: {
  document: Record<string, unknown>;
  denyAllWrites: boolean;
  logger?: Logger;
}): void {
  const retracted: string[] = [];
  for (const key of MAKI_WRITE_TOOL_SECTIONS) {
    const table: Record<string, unknown> = isRecord(document[key]) ? { ...document[key] } : {};
    const existingDeny = isStringArray(table.deny)
      ? table.deny.filter((pattern) => pattern !== CATCH_ALL_PATTERN)
      : [];
    if (!denyAllWrites && isStringArray(table.deny) && table.deny.includes(CATCH_ALL_PATTERN)) {
      retracted.push(`[${key}]`);
    }
    const deny = denyAllWrites ? [...existingDeny, CATCH_ALL_PATTERN] : existingDeny;
    if (deny.length > 0) {
      table.deny = deny;
    } else if (isStringArray(table.deny)) {
      delete table.deny;
    }
    if (Object.keys(table).length > 0) {
      document[key] = table;
    } else {
      delete document[key];
    }
  }
  if (retracted.length > 0) {
    warnWithFallback(
      logger,
      `${TOOL_LABEL}: removing deny = ["*"] from ${retracted.join(", ")}: rulesync manages that entry for a ` +
        'catch-all "*", "edit" or "write" deny, and none is declared. Declare one to keep the write tools denied.',
    );
  }
}

/**
 * Write a table the canonical config declares. A generated table with content
 * replaces the existing one. One that comes out empty (its rules are all
 * ones Maki cannot write, such as a project catch-all allow) keeps only the
 * existing `deny` list, so no allow or default from an earlier generate
 * survives while a deny the user wrote is not lost; with no deny left, the
 * table is removed.
 */
function setOwnedTable({
  container,
  key,
  table,
}: {
  container: Record<string, unknown>;
  key: string;
  table: Record<string, unknown>;
}): void {
  if (Object.keys(table).length > 0) {
    container[key] = table;
    return;
  }
  const existing = container[key];
  if (isRecord(existing) && isStringArray(existing.deny) && existing.deny.length > 0) {
    container[key] = { deny: existing.deny };
  } else {
    delete container[key];
  }
}

/**
 * Merge all-tools rules into a `[bash]` table the canonical config does not
 * declare: the denies are appended (other entries and keys are kept), and an
 * allow default is switched to prompt when an all-tools ask covers commands.
 */
function mergeIntoUnownedBash({
  document,
  deny,
  prompt,
}: {
  document: Record<string, unknown>;
  deny: string[];
  prompt: boolean;
}): void {
  if (deny.length === 0 && !prompt) return;
  const table: Record<string, unknown> = isRecord(document[SHELL_PERMISSION_CATEGORY])
    ? { ...document[SHELL_PERMISSION_CATEGORY] }
    : {};
  if (deny.length > 0) {
    table.deny = uniq([...(isStringArray(table.deny) ? table.deny : []), ...deny]);
  }
  if (prompt) table.default = MAKI_DEFAULT_BY_ACTION.ask;
  document[SHELL_PERMISSION_CATEGORY] = table;
}

/**
 * Permissions adapter for Maki.
 *
 * Maki reads `.maki/permissions.toml` (project, wins over the user file) and
 * `~/.config/maki/permissions.toml` (user; `%APPDATA%\maki\permissions.toml`
 * on Windows). Maki's own prompt also saves "always" answers into these files,
 * so rulesync replaces only the tables of the categories the canonical config
 * declares (`[bash]`, `[webfetch]`, `[websearch]`, `[mcp.<server>]` per
 * declared server, the top-level `default` when the all-tools `*` category has
 * a catch-all rule, and the `"*"` entry of the write tools' `deny` lists when
 * that category is declared) and keeps everything else, such as a `[write]`
 * allow list saved by Maki. The file is never deleted.
 *
 * In a project, only `deny` rules apply until the folder is trusted in Maki;
 * `allow` lists and `default` are dropped until then.
 *
 * @see https://maki.sh/docs/permissions/
 * @see https://maki.sh/docs/folder-trust/
 */
export class MakiPermissions extends ToolPermissions {
  constructor(params: AiFileParams) {
    super({
      ...params,
      fileContent: params.fileContent ?? "",
    });
  }

  static getSettablePaths({
    global = false,
  }: { global?: boolean } = {}): ToolPermissionsSettablePaths {
    return {
      relativeDirPath: makiConfigDir({ global }),
      relativeFilePath: MAKI_PERMISSIONS_FILE_NAME,
    };
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
    global = false,
  }: ToolPermissionsFromFileParams): Promise<MakiPermissions> {
    const paths = MakiPermissions.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const fileContent = (await readFileContentOrNull(filePath)) ?? "";
    return new MakiPermissions({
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
  }: ToolPermissionsFromRulesyncPermissionsParams): Promise<MakiPermissions> {
    const paths = MakiPermissions.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    // Read without initializing so generation stays side-effect-free under
    // `--dry-run`/`--check`; the write happens later in `writeAiFiles`.
    const existingContent = (await readFileContentOrNull(filePath)) ?? "";
    const document: Record<string, unknown> = {
      ...parseMakiToml({ fileContent: existingContent, filePath }),
    };

    const {
      topLevelDefault,
      ownsTopLevelDefault,
      ownsWriteToolsCatchAll,
      denyAllWrites,
      bashMerge,
      sections,
      mcpServers,
    } = convertToMakiPermissions({
      permission: rulesyncPermissions.getJson().permission,
      global,
      logger,
      existingDocument: document,
    });

    if (ownsWriteToolsCatchAll) {
      applyWriteToolsDenyAll({ document, denyAllWrites, logger });
    }
    mergeIntoUnownedBash({ document, ...bashMerge });

    if (ownsTopLevelDefault) {
      if (topLevelDefault === undefined) {
        delete document.default;
      } else {
        document.default = topLevelDefault;
      }
    }
    for (const [key, section] of sections) {
      setOwnedTable({ container: document, key, table: toTomlSection(section) });
    }
    if (mcpServers.size > 0) {
      const mcp: Record<string, unknown> = isRecord(document[MAKI_MCP_SECTION_KEY])
        ? { ...document[MAKI_MCP_SECTION_KEY] }
        : {};
      for (const [server, section] of mcpServers) {
        setOwnedTable({ container: mcp, key: server, table: toTomlSection(section) });
      }
      if (Object.keys(mcp).length > 0) {
        document[MAKI_MCP_SECTION_KEY] = mcp;
      } else {
        delete document[MAKI_MCP_SECTION_KEY];
      }
    }

    // smol-toml writes top-level keys before tables, so `default` stays a
    // top-level key wherever it sits in the object.
    return new MakiPermissions({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent: smolToml.stringify(document),
      validate: true,
      global,
    });
  }

  toRulesyncPermissions({ logger }: { logger?: Logger } = {}): RulesyncPermissions {
    const document = parseMakiToml({
      fileContent: this.getFileContent(),
      filePath: join(this.getRelativeDirPath(), this.getRelativeFilePath()),
    });
    const permission = convertFromMakiPermissions({ document, global: this.global, logger });
    return this.toRulesyncPermissionsDefault({
      fileContent: JSON.stringify({ permission }, null, 2),
    });
  }
}
