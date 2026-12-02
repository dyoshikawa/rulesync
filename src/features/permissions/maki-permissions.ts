import { join } from "node:path";

import { uniq } from "es-toolkit";
import * as smolToml from "smol-toml";

import { MAKI_PERMISSIONS_FILE_NAME, makiConfigDir } from "../../constants/maki-paths.js";
import type { AiFileParams } from "../../types/ai-file.js";
import type { PermissionAction, PermissionsConfig } from "../../types/permissions.js";
import { readFileContentOrNull } from "../../utils/file.js";
import { type Logger, warnWithFallback } from "../../utils/logger.js";
import { isPrototypePollutionKey } from "../../utils/prototype-pollution.js";
import { isRecord, isStringArray } from "../../utils/type-guards.js";
import { parseMakiToml } from "../mcp/maki-mcp.js";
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
  if (tool === "" || server.includes(".")) return undefined;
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
  sections: Map<string, MakiSection>;
  mcpServers: Map<string, MakiSection>;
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
  state.ownsTopLevelDefault = true;
  for (const [pattern, action] of Object.entries(rules)) {
    if (pattern === CATCH_ALL_PATTERN) {
      const holder: MakiSection = {};
      setDefault({ state, target: holder, action, label: '"*" (top-level default)' });
      state.topLevelDefault = holder.default;
    } else if (action === "deny") {
      pushPattern(sectionOf(state.sections, SHELL_PERMISSION_CATEGORY), "deny", pattern);
    }
    // A pattern-specific `ask` is honored by withholding the allows it
    // overlaps; a pattern-specific `allow` is not carried, as no single Maki
    // section stands for every tool.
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
      // Maki matches MCP rules by tool name only, never by argument.
      state.skippedMcpRules.push(`${category}: ${pattern}`);
    } else if (parsed.tool === CATCH_ALL_PATTERN) {
      setDefault({ state, target: server, action, label: `"${category}"` });
    } else if (action === "ask") {
      state.skippedAsks.push(category);
    } else {
      pushPattern(server, action, parsed.tool);
    }
  }
}

function warnAboutSkippedRules(state: MakiConversion, logger?: Logger): void {
  if (state.skippedAsks.length > 0) {
    warnWithFallback(
      logger,
      `${TOOL_LABEL} permissions have no per-pattern "ask"; skipping ${state.skippedAsks.join(", ")} ` +
        "(the input falls back to the section default, which prompts unless set otherwise).",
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
        `${state.skippedCategories.join(", ")} (only bash, webfetch, websearch, the all-tools "*" default and ` +
        "mcp__<server>__<tool> are mapped); skipping them.",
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
 *   `default`. A pattern-specific `deny` there also covers shell commands, so
 *   it is added to `[bash].deny`.
 * - `mcp__<server>__<tool>` categories with a `*` rule map to the
 *   `[mcp.<server>]` tables: the tool name goes into `allow` / `deny`, and a
 *   `mcp__<server>__*` rule becomes the server's `default`.
 *
 * Maki has no per-pattern `ask`, so such a rule is skipped (the input falls
 * back to the section default, `prompt` unless set otherwise), and any
 * `allow` it overlaps is withheld so it cannot auto-approve what the `ask`
 * should prompt for. A project file cannot set `default = "allow"` (Maki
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
}: {
  permission: Permission;
  global: boolean;
  logger?: Logger;
}): {
  topLevelDefault?: string;
  ownsTopLevelDefault: boolean;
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
    isSkippedAsk: ({ pattern }) => pattern !== CATCH_ALL_PATTERN,
  });

  const state: MakiConversion = {
    global,
    ownsTopLevelDefault: false,
    sections: new Map(),
    mcpServers: new Map(),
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
    } else if (Object.keys(rules).length > 0) {
      state.skippedCategories.push(category);
    }
  }

  warnAboutSkippedRules(state, logger);

  return {
    topLevelDefault: state.topLevelDefault,
    ownsTopLevelDefault: state.ownsTopLevelDefault,
    sections: state.sections,
    mcpServers: state.mcpServers,
  };
}

function readSectionRules(section: unknown): Record<string, PermissionAction> {
  const rules: Record<string, PermissionAction> = {};
  if (!isRecord(section)) return rules;
  const defaultAction =
    typeof section.default === "string" ? ACTION_BY_MAKI_DEFAULT[section.default] : undefined;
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
 */
export function convertFromMakiPermissions(document: Record<string, unknown>): Permission {
  const permission: Permission = {};
  const topLevelDefault =
    typeof document.default === "string" ? ACTION_BY_MAKI_DEFAULT[document.default] : undefined;
  if (topLevelDefault) {
    permission[ALL_TOOLS_PERMISSION_CATEGORY] = { [CATCH_ALL_PATTERN]: topLevelDefault };
  }
  for (const category of MAKI_MAPPED_CATEGORIES) {
    const rules = readSectionRules(document[category]);
    if (Object.keys(rules).length > 0) permission[category] = rules;
  }
  const mcp = document[MAKI_MCP_SECTION_KEY];
  if (isRecord(mcp)) {
    for (const [server, section] of Object.entries(mcp)) {
      if (isPrototypePollutionKey(server) || server.includes(".") || !isRecord(section)) continue;
      for (const [tool, action] of Object.entries(readSectionRules(section))) {
        if (tool !== CATCH_ALL_PATTERN && !MAKI_MCP_TOOL_NAME_PATTERN.test(tool)) continue;
        permission[`${MCP_CATEGORY_PREFIX}${server}__${tool}`] = { [CATCH_ALL_PATTERN]: action };
      }
    }
  }
  return permission;
}

/**
 * Permissions adapter for Maki.
 *
 * Maki reads `.maki/permissions.toml` (project, wins over the user file) and
 * `~/.config/maki/permissions.toml` (user; `%APPDATA%\maki\permissions.toml`
 * on Windows). Maki's own prompt also saves "always" answers into these files,
 * so rulesync replaces only the tables of the categories the canonical config
 * declares (`[bash]`, `[webfetch]`, `[websearch]`, `[mcp.<server>]` per
 * declared server, and the top-level `default` when the all-tools `*` category
 * is declared) and keeps every other table, such as a `[write]` allow list
 * saved by Maki. The file is never deleted.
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

    const { topLevelDefault, ownsTopLevelDefault, sections, mcpServers } = convertToMakiPermissions(
      {
        permission: rulesyncPermissions.getJson().permission,
        global,
        logger,
      },
    );

    if (ownsTopLevelDefault) {
      if (topLevelDefault === undefined) {
        delete document.default;
      } else {
        document.default = topLevelDefault;
      }
    }
    for (const [key, section] of sections) {
      const table = toTomlSection(section);
      if (Object.keys(table).length > 0) {
        document[key] = table;
      } else {
        delete document[key];
      }
    }
    if (mcpServers.size > 0) {
      const mcp: Record<string, unknown> = isRecord(document[MAKI_MCP_SECTION_KEY])
        ? { ...document[MAKI_MCP_SECTION_KEY] }
        : {};
      for (const [server, section] of mcpServers) {
        const table = toTomlSection(section);
        if (Object.keys(table).length > 0) {
          mcp[server] = table;
        } else {
          delete mcp[server];
        }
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

  toRulesyncPermissions(): RulesyncPermissions {
    const document = parseMakiToml({
      fileContent: this.getFileContent(),
      filePath: join(this.getRelativeDirPath(), this.getRelativeFilePath()),
    });
    return this.toRulesyncPermissionsDefault({
      fileContent: JSON.stringify({ permission: convertFromMakiPermissions(document) }, null, 2),
    });
  }
}
