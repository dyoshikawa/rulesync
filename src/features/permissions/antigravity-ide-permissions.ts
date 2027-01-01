import { join } from "node:path";

import {
  ANTIGRAVITY_IDE_PERMISSIONS_DIR,
  ANTIGRAVITY_IDE_PERMISSIONS_FILE_NAME,
} from "../../constants/antigravity-ide-paths.js";
import type { AiFileParams } from "../../types/ai-file.js";
import { uniq } from "../../utils/array.js";
import { formatError } from "../../utils/error.js";
import { readFileContentOrNull } from "../../utils/file.js";
import { blankBom } from "../../utils/jsonc.js";
import { fallbackLogger } from "../../utils/logger.js";
import { lookupOwn } from "../../utils/own-lookup.js";
import { isRecord } from "../../utils/type-guards.js";
import {
  convertAntigravityToRulesyncPermissions,
  convertRulesyncToAntigravityPermissions,
} from "./antigravity-targets.js";
import { RulesyncPermissions } from "./rulesync-permissions.js";
import { MCP_CATEGORY_PREFIX } from "./shell-command-categories.js";
import { parseToolPatternEntry } from "./tool-pattern-entry.js";
import {
  ToolPermissions,
  type ToolPermissionsFromFileParams,
  type ToolPermissionsFromRulesyncPermissionsParams,
  type ToolPermissionsSettablePaths,
} from "./tool-permissions.js";

/**
 * Shape of the Antigravity IDE workspace `settings.json` permissions block.
 *
 * Antigravity 2.0 stores agent permissions as Claude-Code-style
 * `permissions.allow/ask/deny` arrays of `action(target)` entries, evaluated
 * `Deny > Ask > Allow`. The committable, project-scoped surface is the workspace
 * `.antigravity/settings.json` file (the User-scope settings file is a
 * platform-dependent VS-Code-style path, so it is not generated here).
 *
 * @see https://antigravity.google/docs/permissions
 */
type AntigravityIdeSettingsJson = {
  permissions?: {
    allow?: string[];
    ask?: string[];
    deny?: string[];
  };
  [key: string]: unknown;
};

/**
 * Deliberate mapping from rulesync canonical permission categories to the
 * Antigravity IDE action vocabulary (`read_file`, `write_file`, `read_url`,
 * `command`, `mcp`, plus `execute_url` / `download_url` / `unsandboxed` which
 * have no canonical equivalent and keep their names; their targets are translated like
 * `read_url` / `command` ones). `edit` and `write` both map to `write_file`, and
 * `webfetch` / `websearch` both map to `read_url`; on import those collapse to
 * the canonical `write` / `webfetch` form (a documented, lossy normalization).
 */
const CANONICAL_TO_IDE_ACTION: Record<string, string> = {
  read: "read_file",
  edit: "write_file",
  write: "write_file",
  bash: "command",
  webfetch: "read_url",
  websearch: "read_url",
  mcp: "mcp",
};

const IDE_ACTION_TO_CANONICAL: Record<string, string> = {
  read_file: "read",
  write_file: "write",
  command: "bash",
  read_url: "webfetch",
  mcp: "mcp",
};

function toIdeAction(canonical: string): string {
  // Every `mcp__...` category is written as an `mcp(...)` entry, so it
  // manages all of them, as the bare `mcp` category does: a hand-written
  // `mcp(...)` entry is replaced once any MCP category is configured.
  if (canonical.startsWith(MCP_CATEGORY_PREFIX)) {
    return "mcp";
  }
  return lookupOwn({ record: CANONICAL_TO_IDE_ACTION, key: canonical }) ?? canonical;
}

function toCanonicalCategory(ideAction: string): string {
  return lookupOwn({ record: IDE_ACTION_TO_CANONICAL, key: ideAction }) ?? ideAction;
}

/**
 * Permissions generator for the Google Antigravity IDE (Antigravity 2.0).
 *
 * Writes the agent permission allow/ask/deny lists to the workspace
 * `.antigravity/settings.json` (project scope only — the User-scope settings
 * file is a platform-dependent path outside rulesync's home-relative global
 * model). The file holds other workspace settings besides permissions, so it is
 * never deleted; the `permissions` block is merged in place.
 */
export class AntigravityIdePermissions extends ToolPermissions {
  constructor(params: AiFileParams) {
    super({
      ...params,
      fileContent: params.fileContent ?? "{}",
    });
  }

  static getSettablePaths(): ToolPermissionsSettablePaths {
    return {
      relativeDirPath: ANTIGRAVITY_IDE_PERMISSIONS_DIR,
      relativeFilePath: ANTIGRAVITY_IDE_PERMISSIONS_FILE_NAME,
    };
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
  }: ToolPermissionsFromFileParams): Promise<AntigravityIdePermissions> {
    const paths = AntigravityIdePermissions.getSettablePaths();
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const fileContent = (await readFileContentOrNull(filePath)) ?? '{"permissions":{}}';
    return new AntigravityIdePermissions({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent,
      validate,
    });
  }

  static async fromRulesyncPermissions({
    outputRoot = process.cwd(),
    rulesyncPermissions,
    logger = fallbackLogger,
  }: ToolPermissionsFromRulesyncPermissionsParams): Promise<AntigravityIdePermissions> {
    const paths = AntigravityIdePermissions.getSettablePaths();
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const existingContent = (await readFileContentOrNull(filePath)) ?? JSON.stringify({}, null, 2);
    let settings: AntigravityIdeSettingsJson;
    try {
      settings = JSON.parse(blankBom(existingContent));
    } catch (error) {
      throw new Error(
        `Failed to parse existing Antigravity IDE settings at ${filePath}: ${formatError(error)}`,
        { cause: error },
      );
    }

    const config = rulesyncPermissions.getJson();
    const { allow, ask, deny } = convertRulesyncToAntigravityPermissions({
      config,
      toAction: toIdeAction,
      toolLabel: "Antigravity IDE",
      logger,
    });

    // Tool actions managed by this permissions config (so existing entries for
    // other actions are preserved on regeneration).
    const managedActions = new Set(
      Object.keys(config.permission).map((category) => toIdeAction(category)),
    );

    // Earlier releases wrote MCP tools as bare `mcp__server__tool` actions,
    // which Antigravity ignores, so they go once MCP is managed.
    const isManagedAction = (action: string): boolean =>
      managedActions.has(action) || (managedActions.has("mcp") && action.startsWith("mcp__"));

    const existingPermissions = settings.permissions ?? {};
    const preserve = (entries: string[] | undefined): string[] =>
      (entries ?? []).filter((entry) => !isManagedAction(parseToolPatternEntry(entry).toolName));

    const mergedPermissions: Record<string, unknown> = { ...existingPermissions };
    const mergedAllow = uniq([...preserve(existingPermissions.allow), ...allow].toSorted());
    const mergedAsk = uniq([...preserve(existingPermissions.ask), ...ask].toSorted());
    const mergedDeny = uniq([...preserve(existingPermissions.deny), ...deny].toSorted());

    if (mergedAllow.length > 0) mergedPermissions.allow = mergedAllow;
    else delete mergedPermissions.allow;
    if (mergedAsk.length > 0) mergedPermissions.ask = mergedAsk;
    else delete mergedPermissions.ask;
    if (mergedDeny.length > 0) mergedPermissions.deny = mergedDeny;
    else delete mergedPermissions.deny;

    const merged = { ...settings, permissions: mergedPermissions };

    return new AntigravityIdePermissions({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent: JSON.stringify(merged, null, 2),
      validate: true,
    });
  }

  toRulesyncPermissions(): RulesyncPermissions {
    let settings: AntigravityIdeSettingsJson;
    try {
      settings = JSON.parse(blankBom(this.getFileContent()));
      if (!isRecord(settings)) throw new Error("Expected a JSON object");
    } catch (error) {
      throw new Error(
        `Failed to parse Antigravity IDE permissions content in ${join(this.getRelativeDirPath(), this.getRelativeFilePath())}: ${formatError(error)}`,
        { cause: error },
      );
    }

    const permissions = settings.permissions ?? {};
    const config = convertAntigravityToRulesyncPermissions({
      allow: permissions.allow ?? [],
      ask: permissions.ask ?? [],
      deny: permissions.deny ?? [],
      toCategory: toCanonicalCategory,
      toolLabel: "Antigravity IDE",
      logger: fallbackLogger,
    });

    return this.toRulesyncPermissionsDefault({
      fileContent: JSON.stringify(config, null, 2),
    });
  }
}
