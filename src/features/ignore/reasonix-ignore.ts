import { join } from "node:path";

import {
  REASONIX_GLOBAL_DIR,
  REASONIX_GLOBAL_PERMISSIONS_FILE_NAME,
  REASONIX_PROJECT_PERMISSIONS_FILE_NAME,
} from "../../constants/reasonix-paths.js";
import type { ClaudeSettingsJson } from "../../types/claude-settings.js";
import { uniq } from "../../utils/array.js";
import { readFileContentOrNull } from "../../utils/file.js";
import { isPlainObject, toStringArray } from "../../utils/type-guards.js";
import { getRunSharedEntries, recordRunSharedEntries } from "../../utils/warned-once.js";
import {
  REASONIX_LEGACY_READ_TOOL_NAME,
  REASONIX_READ_TOOL_NAME,
  toReasonixTable,
  warnIfReasonixNestedProjectConfigShadowed,
} from "../shared/reasonix-config-table.js";
import {
  applyIgnoreReadDenies,
  buildReadDenyEntry,
  findOverriddenReadDenies,
  formatOverriddenReadDenies,
  ignoreReadDeniesKey,
  isReadDenyEntry,
  parseSharedConfig,
  permissionsReadAskEntriesKey,
  permissionsReadDenyEntriesKey,
  permissionsReadEntriesKey,
  type SharedConfigDocument,
  stringifySharedConfig,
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

export type ReasonixIgnoreParams = ToolIgnoreParams;

const permissionsTableOf = (document: SharedConfigDocument): Record<string, unknown> =>
  toReasonixTable(document.permissions);

/**
 * Reshape the parsed TOML document into the `permissions.allow/ask/deny` shape
 * {@link applyIgnoreReadDenies} operates on. Reasonix's `[permissions]` table
 * is Claude-Code-shaped (SPEC.md §3.7), so the entry-level ownership rule the
 * gateway already implements applies verbatim; only the surrounding file
 * format differs. Sibling keys such as `mode` pass through untouched.
 */
const asClaudeStyleSettings = (
  document: SharedConfigDocument,
  permissionsReadDenyEntries?: ReadonlySet<string>,
): ClaudeSettingsJson => {
  const table = permissionsTableOf(document);
  return {
    ...document,
    permissions: {
      ...table,
      allow: toStringArray(table.allow),
      ask: toStringArray(table.ask),
      // Read denies rulesync wrote under the legacy `Read(...)` spelling never
      // matched a Reasonix tool. They are dropped here so the `read_file(...)`
      // replacements below are the only copies left — unless permissions
      // explicitly emits that entry via `reasonix.rawDeny`.
      deny: toStringArray(table.deny).filter(
        (entry) =>
          !isReadDenyEntry(entry, REASONIX_LEGACY_READ_TOOL_NAME) ||
          (permissionsReadDenyEntries?.has(entry) ?? false),
      ),
    },
  };
};

/** The pattern of a `read_file(...)` (or legacy `Read(...)`) deny, else null. */
const readDenyPatternOf = (entry: string): string | null => {
  for (const toolName of [REASONIX_READ_TOOL_NAME, REASONIX_LEGACY_READ_TOOL_NAME]) {
    if (isReadDenyEntry(entry, toolName)) {
      return claudeReadDenyPathToIgnorePattern({
        path: entry.slice(toolName.length + 1, -1),
        toolLabel: "Reasonix",
      });
    }
  }
  return null;
};

/**
 * Drop a `[permissions]` table that ended up with nothing in it, so an empty
 * `.rulesyncignore` does not add a bare table header to a file that never had
 * one. A table that was empty before stays: the permissions feature writes one,
 * and removing it here would make `--check` report a change on every run.
 */
const withoutEmptyPermissions = ({
  settings,
  existingDocument,
}: {
  settings: ClaudeSettingsJson;
  existingDocument: SharedConfigDocument;
}): SharedConfigDocument => {
  const document = { ...settings } as SharedConfigDocument;
  const permissions = document.permissions;
  const existing = existingDocument.permissions;
  if (isPlainObject(existing) && Object.keys(existing).length === 0) return document;
  if (isPlainObject(permissions) && Object.keys(permissions).length === 0) {
    delete document.permissions;
  }
  return document;
};

/**
 * Writes `.rulesyncignore` patterns as `read_file(<pattern>)` entries in the
 * `[permissions] deny` table of `reasonix.toml` (project) /
 * `~/.reasonix/config.toml` (global).
 *
 * `deny` is the right target rather than `[sandbox] forbid_read`: deny rules
 * take glob specifiers (`Edit(docs/**)`) and are "a hard block in every mode",
 * while `forbid_read` is documented as absolute paths with no glob support.
 * The tool is spelled `read_file` because Reasonix matches rule tools against
 * its registered tool names (see {@link REASONIX_READ_TOOL_NAME}); a legacy
 * `Read(...)` deny is still read back on import.
 * @see https://github.com/esengine/DeepSeek-Reasonix/blob/main-v2/docs/SPEC.md
 */
export class ReasonixIgnore extends ToolIgnore {
  constructor(params: ReasonixIgnoreParams) {
    super(params);

    const document = parseSharedConfig({
      format: "toml",
      fileContent: this.fileContent,
      filePath: join(this.getRelativeDirPath(), this.getRelativeFilePath()),
      invalidRootPolicy: "error",
    });
    this.patterns = toStringArray(permissionsTableOf(document).deny);
  }

  static getSettablePaths({
    global = false,
  }: ToolIgnoreSettablePathsParams = {}): ToolIgnoreSettablePaths {
    return {
      relativeDirPath: global ? REASONIX_GLOBAL_DIR : ".",
      relativeFilePath: global
        ? REASONIX_GLOBAL_PERMISSIONS_FILE_NAME
        : REASONIX_PROJECT_PERMISSIONS_FILE_NAME,
    };
  }

  /**
   * The config file also carries `[[plugins]]`, `[permissions]` rules from the
   * permissions feature and user-authored tables, so rulesync must never
   * delete it.
   */
  override isDeletable(): boolean {
    return false;
  }

  toRulesyncIgnore(): RulesyncIgnore {
    const rulesyncPatterns = uniq(
      this.patterns
        .map((entry) => readDenyPatternOf(entry))
        .filter((pattern): pattern is string => pattern !== null && pattern.length > 0),
    );

    return this.toRulesyncIgnoreDefault({ fileContent: rulesyncPatterns.join("\n") });
  }

  static async fromRulesyncIgnore({
    outputRoot = process.cwd(),
    rulesyncIgnore,
    global = false,
    logger,
  }: ToolIgnoreFromRulesyncIgnoreParams): Promise<ReasonixIgnore> {
    await warnIfReasonixNestedProjectConfigShadowed({
      outputRoot,
      global,
      logger,
    });
    const patterns = parseIgnorePatterns(rulesyncIgnore.getFileContent());
    const readDenies = patterns.map((pattern) =>
      buildReadDenyEntry(pattern, REASONIX_READ_TOOL_NAME),
    );

    const paths = this.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const existingContent = (await readFileContentOrNull(filePath)) ?? "";
    const existingDocument = parseSharedConfig({
      format: "toml",
      fileContent: existingContent,
      filePath,
      invalidRootPolicy: "error",
    });

    // Record the ignore-derived entries only when a same-run permissions step
    // also writes this file, so permissions keeps the ones it does not name.
    const permissionsEntries = getRunSharedEntries(permissionsReadEntriesKey(filePath));
    if (permissionsEntries !== undefined) {
      recordRunSharedEntries(ignoreReadDeniesKey(filePath), readDenies);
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
        readDenies,
        readToolName: REASONIX_READ_TOOL_NAME,
        permissionsReadEntries,
        permissionsReadAskEntries,
        permissionsReadDenyEntries,
      });
      if (overridden.length > 0) {
        logger?.warn(
          `Reasonix ignore: skipping ${formatOverriddenReadDenies(overridden)} ` +
            `because permissions rules for this file take precedence.`,
        );
      }
    }

    // The gateway owns the `permissions.deny` merge shared with the permissions
    // feature; here we only state the intent (deny these Read patterns).
    const document = withoutEmptyPermissions({
      existingDocument,
      settings: applyIgnoreReadDenies({
        settings: asClaudeStyleSettings(existingDocument, permissionsReadDenyEntries),
        readDenies,
        readToolName: REASONIX_READ_TOOL_NAME,
        permissionsReadEntries,
        permissionsReadAskEntries,
        permissionsReadDenyEntries,
      }),
    });

    return new ReasonixIgnore({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent: stringifySharedConfig({ format: "toml", document }),
      validate: true,
      global,
    });
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
    global = false,
  }: ToolIgnoreFromFileParams): Promise<ReasonixIgnore> {
    const paths = this.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const fileContent = (await readFileContentOrNull(filePath)) ?? "";

    return new ReasonixIgnore({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent,
      validate,
      global,
    });
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
    global = false,
  }: ToolIgnoreForDeletionParams): ReasonixIgnore {
    return new ReasonixIgnore({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      fileContent: "",
      validate: false,
      global,
    });
  }
}
