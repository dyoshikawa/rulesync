import { join } from "node:path";

import {
  CLAUDECODE_DIR,
  CLAUDECODE_SETTINGS_FILE_NAME,
  CLAUDECODE_SETTINGS_LOCAL_FILE_NAME,
} from "../../constants/claudecode-paths.js";
import type { SharedWritePath } from "../../lib/shared-file-derive.js";
import type { ClaudeSettingsJson } from "../../types/claude-settings.js";
import { FeatureOptions } from "../../types/features.js";
import { formatError } from "../../utils/error.js";
import { fileExists, readFileContent } from "../../utils/file.js";
import { blankBom } from "../../utils/jsonc.js";
import { isRecord } from "../../utils/type-guards.js";
import * as v from "../../utils/valibot.js";
import { getRunSharedEntries, recordRunSharedEntries } from "../../utils/warned-once.js";
import {
  applyIgnoreReadDenies,
  buildReadDenyEntry,
  findOverriddenReadDenies,
  formatOverriddenReadDenies,
  ignoreReadDeniesKey,
  isReadDenyEntry,
  permissionsReadAskEntriesKey,
  permissionsReadDenyEntriesKey,
  permissionsReadEntriesKey,
  serializeSharedConfigFile,
  sharedConfigFileKey,
} from "../shared/shared-config-gateway.js";
import { claudeReadDenyPathToIgnorePattern } from "./claude-read-deny-pattern.js";
import { RulesyncIgnore } from "./rulesync-ignore.js";
import {
  parseIgnorePatterns,
  ToolIgnore,
  ToolIgnoreForDeletionParams,
  ToolIgnoreFromFileParams,
  ToolIgnoreFromRulesyncIgnoreParams,
  ToolIgnoreParams,
  ToolIgnoreSettablePaths,
  ToolIgnoreSettablePathsParams,
} from "./tool-ignore.js";

export type ClaudecodeIgnoreParams = ToolIgnoreParams;

/**
 * Controls which Claude Code settings file the ignore feature writes to.
 *
 * - `"shared"` (default): writes to `.claude/settings.json` so the deny list
 *   can be committed and shared across the team.
 * - `"local"`: writes to `.claude/settings.local.json`, which is ignored by
 *   git by default and intended for per-developer overrides.
 *
 * History: prior to v7.x the ignore feature wrote to `settings.local.json`;
 * see issue #1094 for the move to shared `settings.json` and #1374 for the
 * follow-up that added this opt-out.
 */
type ClaudecodeIgnoreFileMode = "shared" | "local";

const DEFAULT_FILE_MODE: ClaudecodeIgnoreFileMode = "shared";

/**
 * Schema for the per-feature options object that may be passed via
 * `features.claudecode.ignore = { fileMode: "local" }`. Unknown keys are
 * preserved (`v.looseObject`) so future tools can add their own keys without
 * a coordinated migration, but `fileMode`, when present, must be one of the
 * known literals — typos like `"LOCAL"` or `"private"` are rejected loudly
 * rather than silently falling back to `"shared"`.
 */
const ClaudecodeIgnoreOptionsSchema = v.looseObject({
  fileMode: v.optional(v.picklist(["shared", "local"])),
});

const resolveFileMode = (options?: FeatureOptions | undefined): ClaudecodeIgnoreFileMode => {
  if (!options) return DEFAULT_FILE_MODE;
  const parsed = v.safeParse(ClaudecodeIgnoreOptionsSchema, options);
  if (!parsed.success) {
    throw new Error(
      `Invalid options for claudecode ignore feature: ${parsed.error.message}. ` +
        `\`fileMode\` must be either "shared" or "local".`,
    );
  }
  return parsed.data.fileMode ?? DEFAULT_FILE_MODE;
};

const fileNameForMode = (fileMode: ClaudecodeIgnoreFileMode): string => {
  return fileMode === "local" ? CLAUDECODE_SETTINGS_LOCAL_FILE_NAME : CLAUDECODE_SETTINGS_FILE_NAME;
};

export class ClaudecodeIgnore extends ToolIgnore {
  constructor(params: ClaudecodeIgnoreParams) {
    super(params);

    const parsed: unknown = JSON.parse(blankBom(this.fileContent));
    if (!isRecord(parsed)) {
      throw new Error("Expected a JSON object");
    }
    const jsonValue = parsed as ClaudeSettingsJson;
    this.patterns = jsonValue.permissions?.deny ?? [];
  }

  static getSettablePaths(params?: ToolIgnoreSettablePathsParams): ToolIgnoreSettablePaths {
    const fileMode = resolveFileMode(params?.options);
    return {
      relativeDirPath: CLAUDECODE_DIR,
      relativeFilePath: fileNameForMode(fileMode),
    };
  }

  /**
   * The `fileMode: "local"` twin, `.claude/settings.local.json`: a settable
   * path only under that option, so the default `getSettablePaths` does not
   * report it, and the gateway would otherwise not know the file has a writer.
   */
  static getExtraSharedWritePaths(): SharedWritePath[] {
    return [
      { relativeDirPath: CLAUDECODE_DIR, relativeFilePath: CLAUDECODE_SETTINGS_LOCAL_FILE_NAME },
    ];
  }

  /**
   * ClaudecodeIgnore uses settings.json (or settings.local.json), which can
   * include non-ignore settings. It should not be deleted by rulesync.
   *
   * NOTE: Because this returns `false`, switching `fileMode` (e.g. from
   * `"local"` to `"shared"`) will not automatically clean up deny patterns
   * in the previously-used file. Users must manually remove stale deny
   * entries from the old file when changing `fileMode`.
   */
  override isDeletable(): boolean {
    return false;
  }

  toRulesyncIgnore(): RulesyncIgnore {
    // Convert ClaudecodeIgnore patterns to RulesyncIgnore format
    // ClaudecodeIgnore stores patterns as "Read(pattern)" in JSON
    // RulesyncIgnore expects plain patterns in text format
    // `Read(./.env)` is translated to the gitignore pattern `/.env`; paths with
    // no project-relative form are skipped with a warning.
    const rulesyncPatterns = this.patterns
      .map((pattern) => {
        // Remove "Read(" prefix and ")" suffix if present
        if (isReadDenyEntry(pattern)) {
          return claudeReadDenyPathToIgnorePattern({
            path: pattern.slice(5, -1),
            toolLabel: "Claude Code",
          });
        }
        return pattern;
      })
      .filter((pattern): pattern is string => pattern !== null && pattern.length > 0);

    // Create the content in .rulesync/.aiignore format (one pattern per line)
    const fileContent = rulesyncPatterns.join("\n");

    return new RulesyncIgnore({
      outputRoot: this.outputRoot,
      relativeDirPath: RulesyncIgnore.getSettablePaths().recommended.relativeDirPath,
      relativeFilePath: RulesyncIgnore.getSettablePaths().recommended.relativeFilePath,
      fileContent,
    });
  }

  static async fromRulesyncIgnore({
    outputRoot = process.cwd(),
    rulesyncIgnore,
    options,
    logger,
  }: ToolIgnoreFromRulesyncIgnoreParams): Promise<ClaudecodeIgnore> {
    const patterns = parseIgnorePatterns(rulesyncIgnore.getFileContent());
    const deniedValues = patterns.map((pattern) => buildReadDenyEntry(pattern));

    const paths = this.getSettablePaths({ options });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const exists = await fileExists(filePath);
    const existingFileContent = exists ? await readFileContent(filePath) : "{}";
    let existingJsonValue: ClaudeSettingsJson;
    try {
      const parsed: unknown = JSON.parse(blankBom(existingFileContent));
      if (!isRecord(parsed)) throw new Error("Expected a JSON object");
      existingJsonValue = parsed as ClaudeSettingsJson;
    } catch (error) {
      throw new Error(
        `Failed to parse existing Claude settings at ${filePath}: ${formatError(error)}`,
        { cause: error },
      );
    }

    // Record the ignore-derived entries only when a same-run permissions step
    // also writes this file, so permissions keeps the ones it does not name.
    const permissionsEntries = getRunSharedEntries(permissionsReadEntriesKey(filePath));
    if (permissionsEntries !== undefined) {
      recordRunSharedEntries(ignoreReadDeniesKey(filePath), deniedValues);
    }
    const permissionsReadEntries = permissionsEntries ? new Set(permissionsEntries) : undefined;
    const permissionsReadAskEntries = permissionsEntries
      ? new Set(getRunSharedEntries(permissionsReadAskEntriesKey(filePath)) ?? [])
      : undefined;
    const permissionsReadDenyEntries = permissionsEntries
      ? new Set(getRunSharedEntries(permissionsReadDenyEntriesKey(filePath)) ?? [])
      : undefined;
    if (permissionsReadEntries && permissionsReadDenyEntries) {
      const overridden = findOverriddenReadDenies({
        readDenies: deniedValues,
        permissionsReadEntries,
        permissionsReadAskEntries,
        permissionsReadDenyEntries,
      });
      if (overridden.length > 0) {
        logger?.warn(
          `Claude Code ignore: skipping ${formatOverriddenReadDenies(overridden)} ` +
            `because permissions rules for this file take precedence.`,
        );
      }
    }

    // The gateway owns the `permissions.deny` merge shared with the permissions
    // feature; here we only state the intent (deny these Read patterns).
    const jsonValue = applyIgnoreReadDenies({
      settings: existingJsonValue,
      readDenies: deniedValues,
      permissionsReadEntries,
      permissionsReadAskEntries,
      permissionsReadDenyEntries,
    });

    return new ClaudecodeIgnore({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent: serializeSharedConfigFile({
        fileKey: sharedConfigFileKey(paths),
        document: jsonValue,
        existingContent: existingFileContent,
      }),
      validate: true,
    });
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
    options,
  }: ToolIgnoreFromFileParams): Promise<ClaudecodeIgnore> {
    const paths = this.getSettablePaths({ options });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    // When the settings file does not exist (either shared or local mode),
    // gracefully fall back to an empty settings document instead of throwing.
    // This matches the pattern used by ClaudecodePermissions and ClaudecodeHooks,
    // and prevents `rulesync import` from crashing when .claude/settings.json
    // has not been created yet (see issue #1769).
    const exists = await fileExists(filePath);
    const fileContent = exists ? await readFileContent(filePath) : "{}";

    return new ClaudecodeIgnore({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent: fileContent,
      validate,
    });
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
  }: ToolIgnoreForDeletionParams): ClaudecodeIgnore {
    return new ClaudecodeIgnore({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      fileContent: "{}",
      validate: false,
    });
  }
}
