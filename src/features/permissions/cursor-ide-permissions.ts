import { join } from "node:path";

import { CURSOR_DIR, CURSOR_IDE_PERMISSIONS_FILE_NAME } from "../../constants/cursor-paths.js";
import type { ValidationResult } from "../../types/ai-file.js";
import type { PermissionsConfig } from "../../types/permissions.js";
import { ToolFile } from "../../types/tool-file.js";
import { uniq } from "../../utils/array.js";
import { readFileContentOrNull } from "../../utils/file.js";
import { type Logger, warnWithFallback } from "../../utils/logger.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";
import { applySharedConfigPatch, sharedConfigFileKey } from "../shared/shared-config-gateway.js";
import {
  ALL_TOOLS_PERMISSION_CATEGORY,
  CATCH_ALL_PATTERN,
  collectShellCommandRules,
  createShadowingRestrictionsTest,
  MCP_CATEGORY_PREFIX,
} from "./shell-command-categories.js";

/**
 * The Cursor IDE (Agents Window) allowlist file. The same relative path serves
 * both scopes: `<workspace>/.cursor/permissions.json` and
 * `~/.cursor/permissions.json`. Cursor concatenates the arrays of the two.
 *
 * @see https://docs.grok.com/build/agents-window/reference/permissions
 */
export const CURSOR_IDE_PERMISSIONS_PATHS = {
  relativeDirPath: CURSOR_DIR,
  relativeFilePath: CURSOR_IDE_PERMISSIONS_FILE_NAME,
} as const;

/** Terminal commands that run without approval, matched as command prefixes. */
const TERMINAL_ALLOWLIST_KEY = "terminalAllowlist";

/** MCP tools that run without approval, as `server:tool` entries. */
const MCP_ALLOWLIST_KEY = "mcpAllowlist";

const TOOL_LABEL = "Cursor IDE permissions.json";

/** A Cursor IDE `.cursor/permissions.json` as written by the permissions feature. */
class CursorIdePermissionsFile extends ToolFile {
  validate(): ValidationResult {
    return { success: true, error: null };
  }
}

/**
 * Turn a canonical `bash` glob into a `terminalAllowlist` entry. Cursor matches
 * entries as case-sensitive, word-bounded command prefixes (`git` matches
 * `git status`, not `github`), so only `<prefix> *` and a bare `<prefix>` map cleanly; a bare
 * `<prefix>` widens to every longer command line, as in the other prefix-only
 * adapters. Any other glob shape (`git * push`, `*.sh`) and the catch-all `*`,
 * which `terminalAllowlist` has no entry for, return `undefined`, as does any
 * pattern holding a `:`, which Cursor reads as its `base:argsGlob` separator.
 */
function toTerminalPrefix(pattern: string): string | undefined {
  const trimmed = pattern.trim();
  const prefix = trimmed.endsWith(" *") ? trimmed.slice(0, -2).trimEnd() : trimmed;
  // A `:` is Cursor's `base:argsGlob` separator (`npm:install*`), so a pattern
  // carrying one would be read as an args glob rather than a literal prefix.
  if (prefix.length === 0 || /[*?[\]{}:]/.test(prefix)) {
    return undefined;
  }
  return prefix;
}

/**
 * The widest glob a `bash` pattern stands for once written as a prefix entry,
 * used only to compare allows against restrictions (widening can only withhold
 * more, never fail open).
 */
function widenToTerminalPrefixGlob(pattern: string): string {
  const prefix = toTerminalPrefix(pattern);
  return prefix === undefined ? pattern : `${prefix}*`;
}

/**
 * The `server:tool` entry a canonical MCP rule stands for, or `undefined` when
 * the rule has no `mcpAllowlist` form. `mcp__<server>__<tool>` names the tool in
 * its category and must carry the `*` pattern; the plain `mcp` category takes a
 * `server:tool` pattern as it stands, and its `*` pattern names every tool.
 */
function toMcpEntry(category: string, pattern: string): string | undefined {
  if (category === "mcp") {
    if (pattern === CATCH_ALL_PATTERN) return "*:*";
    return /^[^\s:()]+:[^\s:()]+$/.test(pattern) ? pattern : undefined;
  }
  if (!category.startsWith(MCP_CATEGORY_PREFIX) || category.length <= MCP_CATEGORY_PREFIX.length) {
    return undefined;
  }
  if (pattern !== CATCH_ALL_PATTERN) return undefined;
  const [server = "", ...toolParts] = category.slice(MCP_CATEGORY_PREFIX.length).split("__");
  const tool = toolParts.join("__");
  if (server === "") return undefined;
  return `${server}:${tool === "" ? "*" : tool}`;
}

function isMcpCategory(category: string): boolean {
  return category === "mcp" || category.startsWith(MCP_CATEGORY_PREFIX);
}

/**
 * Restrictions (`deny` and `ask`) written under the all-tools `*` category.
 * `permissions.json` has neither tier, so each one can only withhold the
 * allows it overlaps.
 */
function allToolsRestrictionPatterns(permission: PermissionsConfig["permission"]): string[] {
  const rules = Object.hasOwn(permission, ALL_TOOLS_PERMISSION_CATEGORY)
    ? permission[ALL_TOOLS_PERMISSION_CATEGORY]
    : undefined;
  if (rules === undefined) return [];
  return Object.entries(rules)
    .filter(([, action]) => action !== "allow")
    .map(([pattern]) => pattern);
}

/**
 * Derive `terminalAllowlist` from the canonical `bash` allow rules. Every
 * `bash` or `*` deny and ask withholds the allows it overlaps, compared at the
 * prefix width the entry will have: `permissions.json` has no deny or ask list,
 * so an allow kept beside one would auto-approve the very command it restricts.
 */
function deriveTerminalAllowlist({
  permission,
  logger,
}: {
  permission: PermissionsConfig["permission"];
  logger?: Logger;
}): string[] {
  const { rules } = collectShellCommandRules(permission);
  const shadowing = createShadowingRestrictionsTest(
    rules
      .filter(({ action }) => action !== "allow")
      .map(({ pattern, fromAllToolsCategory }) => ({ pattern, fromAllToolsCategory })),
    { normalizePattern: widenToTerminalPrefixGlob },
  );

  const entries: string[] = [];
  const unmapped: string[] = [];
  const withheld: string[] = [];
  for (const { pattern, action, fromAllToolsCategory } of rules) {
    if (action !== "allow" || fromAllToolsCategory) continue;
    const prefix = toTerminalPrefix(pattern);
    if (prefix === undefined) {
      unmapped.push(pattern);
      continue;
    }
    if (shadowing(pattern).length > 0) {
      withheld.push(pattern);
      continue;
    }
    entries.push(prefix);
  }

  if (unmapped.length > 0) {
    warnWithFallback(
      logger,
      `${TOOL_LABEL}: skipped ${unmapped.length} 'bash' allow rule(s) whose pattern is not a ` +
        `command prefix (${unmapped.map(quoteValueForWarning).join(", ")}). terminalAllowlist ` +
        `matches the start of the command line, so only '<prefix> *' and a bare '<prefix>' can ` +
        `be written.`,
    );
  }
  if (withheld.length > 0) {
    warnWithFallback(
      logger,
      `${TOOL_LABEL}: withheld ${withheld.length} 'bash' allow rule(s) ` +
        `(${withheld.map(quoteValueForWarning).join(", ")}) that overlap a deny or ask rule; ` +
        `permissions.json has no deny or ask list, so writing them would auto-approve the ` +
        `restricted commands.`,
    );
  }
  return uniq(entries).toSorted();
}

/**
 * Derive `mcpAllowlist` from the canonical MCP allow rules. Every MCP or `*`
 * deny and ask withholds the allows it overlaps. Cursor compares both parts of
 * an entry case-insensitively, so the comparison is made in lower case.
 */
function deriveMcpAllowlist({
  permission,
  logger,
}: {
  permission: PermissionsConfig["permission"];
  logger?: Logger;
}): string[] {
  const allows: { label: string; entry: string }[] = [];
  const restrictions: { pattern: string; fromAllToolsCategory: boolean }[] = [];
  const unmapped: string[] = [];

  for (const [category, rules] of Object.entries(permission)) {
    if (!isMcpCategory(category)) continue;
    for (const [pattern, action] of Object.entries(rules)) {
      const entry = toMcpEntry(category, pattern);
      const label = `${category}: ${pattern}`;
      if (action === "allow") {
        if (entry === undefined) {
          unmapped.push(label);
          continue;
        }
        allows.push({ label, entry });
        continue;
      }
      // A restriction with no `server:tool` form (an argument pattern) still
      // names the whole tool for the comparison, so it withholds rather than
      // being lost.
      const restrictionEntry = entry ?? toMcpEntry(category, CATCH_ALL_PATTERN) ?? "*:*";
      restrictions.push({ pattern: restrictionEntry.toLowerCase(), fromAllToolsCategory: false });
    }
  }
  for (const pattern of allToolsRestrictionPatterns(permission)) {
    restrictions.push({ pattern: pattern.toLowerCase(), fromAllToolsCategory: true });
    // A pattern under `*` may name an MCP tool in the canonical
    // `mcp__<server>__<tool>` form; compare it as the `server:tool` entry too.
    if (pattern.startsWith(MCP_CATEGORY_PREFIX)) {
      const entry = toMcpEntry(pattern, CATCH_ALL_PATTERN);
      if (entry !== undefined) {
        restrictions.push({ pattern: entry.toLowerCase(), fromAllToolsCategory: false });
      }
    }
  }

  const shadowing = createShadowingRestrictionsTest(restrictions, {
    normalizePattern: (pattern) => pattern.toLowerCase(),
    comparesCommands: false,
  });
  const entries: string[] = [];
  const withheld: string[] = [];
  for (const { label, entry } of allows) {
    if (shadowing(entry).length > 0) {
      withheld.push(label);
      continue;
    }
    entries.push(entry);
  }

  if (unmapped.length > 0) {
    warnWithFallback(
      logger,
      `${TOOL_LABEL}: skipped ${unmapped.length} MCP allow rule(s) with no 'server:tool' form ` +
        `(${unmapped.map(quoteValueForWarning).join(", ")}). mcpAllowlist names whole tools, so ` +
        `an argument pattern cannot be written.`,
    );
  }
  if (withheld.length > 0) {
    warnWithFallback(
      logger,
      `${TOOL_LABEL}: withheld ${withheld.length} MCP allow rule(s) ` +
        `(${withheld.map(quoteValueForWarning).join(", ")}) that overlap a deny or ask rule; ` +
        `permissions.json has no deny or ask list, so writing them would auto-approve the ` +
        `restricted tools.`,
    );
  }
  return uniq(entries).toSorted();
}

/**
 * The allowlists the canonical config derives for the Cursor IDE, keyed by the
 * `permissions.json` field each one fills.
 */
export function deriveCursorIdeAllowlists({
  config,
  logger,
}: {
  config: PermissionsConfig;
  logger?: Logger;
}): { terminalAllowlist: string[]; mcpAllowlist: string[] } {
  return {
    terminalAllowlist: deriveTerminalAllowlist({ permission: config.permission, logger }),
    mcpAllowlist: deriveMcpAllowlist({ permission: config.permission, logger }),
  };
}

/** Whether the `cursor.ideAllowlists` opt-in is set. */
export function writesCursorIdeAllowlists(config: PermissionsConfig): boolean {
  return config.cursor?.ideAllowlists === true;
}

/**
 * The Cursor IDE `.cursor/permissions.json` (project) or
 * `~/.cursor/permissions.json` (global) carrying `terminalAllowlist` and
 * `mcpAllowlist`, or `null` when the `cursor.ideAllowlists` opt-in is not set
 * or there is nothing to write.
 *
 * Only those two keys are owned; `autoRun` and every other key the file holds
 * are kept. A list the canonical config derives no entries for is removed
 * rather than written empty: upstream reads an empty array as "allow nothing"
 * and stops falling back to the in-app allowlist, while an absent key leaves
 * that allowlist in charge. `ask` and `deny` have no `permissions.json`
 * counterpart, so they only withhold the allows they overlap.
 *
 * @see https://docs.grok.com/build/agents-window/reference/permissions
 */
export async function createCursorIdePermissionsFile({
  outputRoot = process.cwd(),
  config,
  logger,
}: {
  outputRoot?: string;
  config: PermissionsConfig;
  logger?: Logger;
}): Promise<CursorIdePermissionsFile | null> {
  if (!writesCursorIdeAllowlists(config)) return null;

  const filePath = join(
    outputRoot,
    CURSOR_IDE_PERMISSIONS_PATHS.relativeDirPath,
    CURSOR_IDE_PERMISSIONS_PATHS.relativeFilePath,
  );
  // Read without initializing so a dry run or `--check` stays side-effect-free.
  const existingContent = await readFileContentOrNull(filePath);
  const { terminalAllowlist, mcpAllowlist } = deriveCursorIdeAllowlists({ config, logger });
  if (existingContent === null && terminalAllowlist.length === 0 && mcpAllowlist.length === 0) {
    return null;
  }

  return new CursorIdePermissionsFile({
    outputRoot,
    ...CURSOR_IDE_PERMISSIONS_PATHS,
    fileContent: applySharedConfigPatch({
      fileKey: sharedConfigFileKey(CURSOR_IDE_PERMISSIONS_PATHS),
      feature: "permissions",
      existingContent: existingContent ?? "",
      patch: {
        [TERMINAL_ALLOWLIST_KEY]: terminalAllowlist.length > 0 ? terminalAllowlist : undefined,
        [MCP_ALLOWLIST_KEY]: mcpAllowlist.length > 0 ? mcpAllowlist : undefined,
      },
      filePath,
      logger,
    }),
  });
}
