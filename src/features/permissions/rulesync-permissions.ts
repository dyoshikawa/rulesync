import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import {
  RULESYNC_PERMISSIONS_FILE_NAME,
  RULESYNC_PERMISSIONS_LEGACY_FILE_NAME,
  RULESYNC_PERMISSIONS_LEGACY_RELATIVE_FILE_PATH,
  RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH,
  RULESYNC_RELATIVE_DIR_PATH,
} from "../../constants/rulesync-paths.js";
import type { ValidationResult } from "../../types/ai-file.js";
import {
  isBlankPermissionKey,
  isPermissionAction,
  type PermissionAction,
  type PermissionsConfig,
  RulesyncPermissionsFileSchema,
} from "../../types/permissions.js";
import type { RulesyncFileFromFileParams, RulesyncFileParams } from "../../types/rulesync-file.js";
import { RulesyncFile } from "../../types/rulesync-file.js";
import { resolveToolTargetAliasesInBlocks } from "../../types/tool-target-aliases.js";
import type { ToolTarget } from "../../types/tool-targets.js";
import {
  type OrderedKeyPaths,
  structuredValuesEquivalent,
} from "../../utils/content-equivalence.js";
import { fileExistsStrict, readFileContent } from "../../utils/file.js";
import { matchesGlob } from "../../utils/glob.js";
import {
  droppedPollutionKeysError,
  parseJsonc,
  parseJsoncReportingDroppedKeys,
} from "../../utils/jsonc.js";
import { type Logger, warnWithFallback } from "../../utils/logger.js";
import {
  RulesyncSourceNotFoundError,
  getRulesyncSourceCandidates,
  type RulesyncSourceSettablePaths,
} from "../../utils/rulesync-source-path.js";
import { isRecord } from "../../utils/type-guards.js";
import * as v from "../../utils/valibot.js";
import { keepLastMatchOrder } from "./last-match-import-order.js";
import { isStricterAction } from "./single-action-collapse.js";

export type RulesyncPermissionsParams = RulesyncFileParams;

export type RulesyncPermissionsFromFileParams = Pick<
  RulesyncFileFromFileParams,
  "outputRoot" | "validate" | "relativeDirPath"
>;

type RulesyncPermissionsSettablePaths = RulesyncSourceSettablePaths;

export class RulesyncPermissions extends RulesyncFile {
  private readonly json: PermissionsConfig;
  /**
   * Prototype-pollution keys the parser removed. They are dropped before the
   * schema ever sees them, so without this record a pattern such as
   * `"__proto__": "deny"` would produce neither an error nor an entry in any
   * generated file — the one failure mode a permissions source must not have.
   */
  private readonly droppedKeys: readonly string[];

  constructor(params: RulesyncPermissionsParams) {
    super({ ...params });

    // Sources may be authored as JSONC (`permissions.jsonc`); plain JSON is
    // valid JSONC, so both variants parse through the same strict parser.
    const { value, droppedKeys } = parseJsoncReportingDroppedKeys({
      content: this.fileContent,
    });
    // A block under a deprecated target alias (`grokcli`) is read as its
    // replacement's block.
    this.json = resolveToolTargetAliasesInBlocks({
      value,
      label: join(this.relativeDirPath, this.relativeFilePath),
    }) as PermissionsConfig;
    this.droppedKeys = droppedKeys;
    if (params.validate) {
      const result = this.validate();
      if (!result.success) {
        throw result.error;
      }
    }
  }

  static getSettablePaths(): RulesyncPermissionsSettablePaths {
    return {
      recommended: {
        relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
        relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
      },
      legacy: [
        {
          relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
          relativeFilePath: RULESYNC_PERMISSIONS_LEGACY_FILE_NAME,
        },
      ],
    };
  }

  /**
   * The canonical document an importer produces from a tool's own config.
   *
   * Every importer has to run the blank-key filter over what it is about to
   * write: the canonical schema rejects a blank pattern and a blank category
   * outright, so a source file carrying either would be refused by the very
   * next `generate` — and that refusal takes the whole file with it, so one
   * blank key imported from one tool stops every tool's permissions from being
   * generated. Building the imported document here rather than calling the
   * filter beside each `new RulesyncPermissions(...)` is what keeps the next
   * importer from forgetting it.
   *
   * `sourcePath` is the tool config being read, used only to name it if
   * something is dropped.
   */
  static fromImportedFileContent({
    outputRoot,
    fileContent,
    sourcePath,
    logger,
  }: {
    outputRoot: string;
    fileContent: string;
    sourcePath?: string;
    logger?: Logger;
  }): RulesyncPermissions {
    return new RulesyncPermissions({
      outputRoot,
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: RULESYNC_PERMISSIONS_FILE_NAME,
      fileContent: withoutBlankPermissionKeys({ fileContent, sourcePath, logger }),
    });
  }

  /**
   * Merge an imported canonical document into the one already on disk, so
   * importing from a second tool does not discard what the first contributed.
   *
   * The rule mirrors {@link RulesyncPermissions.forTarget}: categories merge
   * **per category**. A category the import carries replaces the existing
   * category (the imported tool is authoritative for what it maps), or, with
   * a `baseline`, takes the changes made in the tool (see below); a category
   * it does not carry is kept. An imported category with no rules
   * never replaces an existing one, because an empty category reads as
   * "Rulesync manages this category and it has no rules" and would make the
   * next `generate` delete rules another tool's import produced.
   *
   * The importing tool's own override block (`toolTarget`, resolved through
   * `PERMISSION_OVERRIDE_KEY_ALIASES`) is replaced wholesale, and removed when
   * the import does not produce one: only that tool's import ever writes it, so
   * a setting removed from the tool's own config has to disappear here too.
   * Every other top-level key — `$schema` included — is kept unless the import
   * names it, in which case the imported value replaces it. No importer emits
   * another tool's override block, so those blocks are never touched here.
   *
   * The one exception to the per-category rule is a category that block
   * shaped (`{toolname}.permission`): generate overlaid the block on the
   * shared categories for that tool alone, so the rules it gave come back as
   * the tool's own and go back into the block rather than replacing the
   * shared category every other tool reads. `categoryScope` names the block
   * keys an imported category can carry (see {@link routeImportedPermission}),
   * and an import that would still loosen a shared `deny` or `ask` is
   * reported.
   *
   * `baseline` is what the import reads back from a generate of the existing
   * document, computed in memory: `full` from the document as it is (and
   * `fullBlock` its `permission` in the tool's own block), `shared` from the
   * document without the tool's `permission` block. An import equal
   * to `full` changed nothing in the tool, so the document is kept as it is;
   * otherwise a category is compared with `shared`, so that what the tool's
   * format cannot carry is not mistaken for a change the user made there.
   * `addedRestrictions` are the rules the import added to the shared block
   * itself (see `ToolPermissions.getAddedRestrictions`): on a pattern the
   * document has a stricter rule for, the document's rule is kept, and a
   * category of nothing but added rules keeps the document's other patterns.
   * `lastMatchKeyOrder` is given for a tool whose file decides by its order
   * (see `ToolPermissions.getLastMatchKeyOrder`): an import then changed
   * nothing only when the order is the same too, and a rule the file overrides
   * with a later catch-all stays overridden (see `keepLastMatchOrder`).
   *
   * A target listed in {@link IMPORT_SKIPS_SHARED_OVERRIDE_BLOCK_TARGETS}
   * reads an override block another target also reads from a *different* file
   * (Qoder CN shares the `qoder` block but keeps its user settings in
   * `~/.qoder-cn/`). Its import leaves that block untouched — present or
   * absent — and imports only the canonical rules, so it never puts its values
   * into the other target's output. The override keys it skipped, and the
   * categories the block scoped (which it imports into neither block), are
   * reported with a warning.
   */
  static mergeImportedJson({
    existing,
    imported,
    toolTarget,
    categoryScope = canonicalCategoryScope,
    keptBlock,
    baseline,
    addedRestrictions = {},
    lastMatchKeyOrder,
    logger,
  }: {
    existing: Record<string, unknown>;
    imported: Record<string, unknown>;
    toolTarget: ToolTarget;
    /**
     * How the importing tool's own block names an imported category (the
     * translator's `importedCategoryScope`). Without it every block key is
     * taken to be the canonical category name.
     */
    categoryScope?: (category: string) => PermissionCategoryScope;
    /**
     * The values of the tool's own block the tool's files gave no reading of
     * (the translator's `getOverrideValuesNotRead`), given the existing block:
     * they are kept rather than dropped with the rest of the block.
     */
    keptBlock?: KeptBlock;
    baseline?: PermissionsImportBaseline | undefined;
    addedRestrictions?: Record<string, Record<string, PermissionAction>>;
    lastMatchKeyOrder?: readonly string[] | undefined;
    logger?: Logger;
  }): Record<string, unknown> {
    const ownOverrideKey = PERMISSION_OVERRIDE_KEY_ALIASES[toolTarget] ?? toolTarget;
    const unchanged = unchangedLastMatchDocument({
      existing,
      imported,
      blockKey: ownOverrideKey,
      baseline,
      categoryScope,
      ordered: lastMatchKeyOrder !== undefined,
    });
    if (unchanged !== undefined) return unchanged;
    const skipsSharedBlock = IMPORT_SKIPS_SHARED_OVERRIDE_BLOCK_TARGETS.has(toolTarget);
    const blockPermission = existingToolBlockPermission({ existing, ownOverrideKey });
    const merged: Record<string, unknown> = { ...existing };
    if (!skipsSharedBlock) {
      delete merged[ownOverrideKey];
    }
    const warnings: string[] = [];
    let scopedImported: Record<string, unknown> = {};
    const importedJson = {
      ...imported,
      permission: withStricterExistingRules({
        permission: imported.permission,
        existingShared: existing.permission,
        added: addedRestrictions,
      }),
    };
    for (const [key, value] of Object.entries(importedJson)) {
      const current = merged[key];
      if (key === "permission") {
        const { shared, scoped } = isSameAsBaseline({ permission: value, baseline, categoryScope })
          ? { shared: {}, scoped: blockPermission }
          : routeImportedPermission({
              permission: value,
              existingShared: isRecord(current) ? current : {},
              blockPermission,
              importedBlock: imported[ownOverrideKey],
              categoryScope,
              baseline: isRecord(baseline?.shared) ? baseline.shared : undefined,
              context: { toolTarget, blockKey: ownOverrideKey, skipsSharedBlock, warnings },
            });
        scopedImported = scoped;
        merged[key] = mergePermissionCategories({ existing: current, imported: shared });
      } else if (skipsSharedBlock && key === ownOverrideKey) {
        warnSkippedSharedOverrideKeys({
          block: value,
          blockKey: ownOverrideKey,
          toolTarget,
          logger,
        });
      } else if (key === ownOverrideKey) {
        merged[key] = withSharedRestrictions({
          block: value,
          existingShared: existing.permission,
          // What the import wrote itself, before the document's patterns were
          // filled in around its added rules.
          importedShared: imported.permission,
          baselineShared: baseline?.shared,
          categoryScope,
        });
      } else {
        merged[key] = value;
      }
    }
    if (Object.keys(scopedImported).length > 0) {
      if (skipsSharedBlock) {
        warnSkippedScopedCategories({
          categories: scopedImported,
          blockPermission,
          blockKey: ownOverrideKey,
          toolTarget,
          logger,
        });
      } else {
        merged[ownOverrideKey] = withScopedPermission({
          block: merged[ownOverrideKey],
          categories: scopedImported,
        });
      }
    }
    if (!skipsSharedBlock) {
      // Fails the import for a block it cannot keep (an unknown sandbox key).
      keepUnreadBlockValues({ merged, existing, blockKey: ownOverrideKey, keptBlock });
    }
    for (const warning of warnings) warnWithFallback(logger, warning);
    return keepLastMatchOrder({
      document: merged,
      existing,
      importedPermission: imported.permission,
      baseline,
      blockKey: ownOverrideKey,
      nativeKeys: lastMatchKeyOrder,
      categoryScope,
      toolTarget,
      logger,
    });
  }

  /**
   * The order of the shared categories and of the OpenCode-family blocks is
   * the default those tools fall back to (they apply the last matching rule),
   * so an import that only changes it still writes the file.
   */
  override getOrderedKeyPaths(): OrderedKeyPaths {
    return [["permission"], ...LAST_MATCH_OVERRIDE_KEYS.map((key) => [key, "permission"])];
  }

  validate(): ValidationResult {
    if (this.droppedKeys.length > 0) {
      return {
        success: false,
        error: droppedPollutionKeysError({
          sourcePath: this.getRelativePathFromCwd(),
          droppedKeys: this.droppedKeys,
        }),
      };
    }
    const result = v.safeParse(RulesyncPermissionsFileSchema, this.json);
    if (!result.success) {
      return { success: false, error: result.error };
    }
    return { success: true, error: null };
  }

  static async fromFile({
    outputRoot = process.cwd(),
    relativeDirPath,
    validate = true,
  }: RulesyncPermissionsFromFileParams): Promise<RulesyncPermissions> {
    const paths = RulesyncPermissions.getSettablePaths();
    // `relativeDirPath` overrides the class-level default (`.rulesync/`) for
    // both recommended and legacy candidates so a caller loading from
    // e.g. `.rulesync.local/` finds files in that tree instead. See the
    // `inputRoots` design note.
    const overrideDirPath = relativeDirPath;

    // The .jsonc variant takes precedence when both files exist.
    for (const candidate of getRulesyncSourceCandidates({ paths })) {
      const candidateDirPath = overrideDirPath ?? candidate.relativeDirPath;
      const filePath = join(outputRoot, candidateDirPath, candidate.relativeFilePath);

      if (!(await fileExistsStrict(filePath))) {
        continue;
      }

      const fileContent = await readFileContent(filePath);

      return new RulesyncPermissions({
        outputRoot,
        relativeDirPath: candidateDirPath,
        relativeFilePath: candidate.relativeFilePath,
        fileContent,
        validate,
      });
    }

    throw new RulesyncSourceNotFoundError(
      `No ${RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH} or ${RULESYNC_PERMISSIONS_LEGACY_RELATIVE_FILE_PATH} found.`,
    );
  }

  getJson(): PermissionsConfig {
    return this.json;
  }

  /**
   * The merged document without the keys the import wrote into the tool's
   * block with the value a generate of the merged shared rules alone reads
   * back there (`readBack`, the read-back of the document without the
   * tool's `permission` block): such a key (the shared `external_directory`
   * OpenCode reads back as its own key, DeepCode's `apply_patch` derived from
   * `edit`) is the shared rule seen through the tool, and keeping it would
   * freeze that rule in the block. The read-back is of the document *after*
   * the import, so a key whose source the import changed (DeepCode's
   * `apply_patch` when `edit` was loosened) differs from it and stays. A key
   * the existing document's block held stays too. A block left empty is
   * removed.
   */
  static withoutReadBackBlockKeys({
    document,
    existing,
    readBack,
    toolTarget,
  }: {
    document: Record<string, unknown>;
    existing: Record<string, unknown>;
    readBack: Record<string, unknown>;
    toolTarget: ToolTarget;
  }): Record<string, unknown> {
    const blockKey = PERMISSION_OVERRIDE_KEY_ALIASES[toolTarget] ?? toolTarget;
    const block = document[blockKey];
    const readBackBlock = readBack[blockKey];
    if (
      IMPORT_SKIPS_SHARED_OVERRIDE_BLOCK_TARGETS.has(toolTarget) ||
      !isRecord(block) ||
      !isRecord(block.permission) ||
      !isRecord(readBackBlock) ||
      !isRecord(readBackBlock.permission)
    ) {
      return document;
    }
    const existingBlock = existingToolBlockPermission({ existing, ownOverrideKey: blockKey });
    const readBackPermission = readBackBlock.permission;
    const permission = Object.fromEntries(
      Object.entries(block.permission).filter(
        ([key, value]) =>
          Object.hasOwn(existingBlock, key) ||
          !Object.hasOwn(readBackPermission, key) ||
          !isDeepStrictEqual(value, readBackPermission[key]),
      ),
    );
    const { permission: _readBack, ...rest } = block;
    const kept = Object.keys(permission).length > 0 ? { ...rest, permission } : rest;
    const { [blockKey]: _block, ...others } = document;
    return Object.keys(kept).length > 0 ? { ...document, [blockKey]: kept } : others;
  }

  /**
   * Put back each `deny` and `ask` the tool's files have (`imported`, the
   * imported document) that a generate of the merged document would no
   * longer give the tool (`readBack`, the read-back of that document) and
   * that the document does not carry itself: a rule generate derived from
   * another one the import changed, such as the `*` restriction OpenCode
   * restates into `bash`, which a loosened `*` no longer restates. It goes to
   * the tool's block key for the category if the block has one, else to the
   * shared category, with a warning naming it. A block key the import wrote
   * itself is the tool's own value and is left alone (Amp's own rules leave
   * out, on purpose, the restriction its entry enforces).
   */
  static keepToolRestrictions({
    document,
    imported,
    readBack,
    readBackScope,
    toolTarget,
    categoryScope = canonicalCategoryScope,
    logger,
  }: {
    document: Record<string, unknown>;
    imported: unknown;
    readBack: Record<string, unknown>;
    /** How the file read back names its categories, where that depends on the file. */
    readBackScope?: ((category: string) => PermissionCategoryScope) | undefined;
    toolTarget: ToolTarget;
    categoryScope?: (category: string) => PermissionCategoryScope;
    logger?: Logger;
  }): Record<string, unknown> {
    const blockKey = PERMISSION_OVERRIDE_KEY_ALIASES[toolTarget] ?? toolTarget;
    if (!isRecord(imported) || !isRecord(imported.permission)) {
      return document;
    }
    const importedBlockPermission = blockPermissionOf({ json: imported, blockKey });
    const readBackPermission = isRecord(readBack.permission) ? readBack.permission : {};
    const result: Record<string, unknown> = { ...document };
    const shared: Record<string, unknown> = isRecord(document.permission)
      ? { ...document.permission }
      : {};
    const blockPermission = { ...blockPermissionOf({ json: document, blockKey }) };
    const kept: string[] = [];
    for (const [category, value] of Object.entries(imported.permission)) {
      const rules = asPatternRules(value);
      const key = categoryScope(category).overrideKey;
      if (rules === undefined || Object.hasOwn(importedBlockPermission, key)) continue;
      const inBlock = asPatternRules(blockPermission[key]) !== undefined;
      // An alias keeps restrictions on unscoped categories but never writes the shared block.
      if (inBlock && IMPORT_SKIPS_SHARED_OVERRIDE_BLOCK_TARGETS.has(toolTarget)) continue;
      const targetKey = inBlock ? key : category;
      const label = inBlock ? `${blockKey}.permission.${key}` : category;
      const patterns = putBackRestrictions({
        rules,
        // Rules read from another key of the tool say nothing about this one.
        readBackRules:
          (readBackScope === undefined || readBackScope(category).overrideKey === key
            ? asPatternRules(readBackPermission[category])
            : undefined) ?? {},
        target: inBlock ? blockPermission : shared,
        targetKey,
      });
      kept.push(...patterns.map((pattern) => `${label} ${JSON.stringify(pattern)}`));
    }
    if (kept.length === 0) {
      return document;
    }
    result.permission = shared;
    if (Object.keys(blockPermission).length > 0) {
      result[blockKey] = {
        ...(document[blockKey] as Record<string, unknown>),
        permission: blockPermission,
      };
    }
    warnWithFallback(
      logger,
      `Import from ${toolTarget}: kept ${kept.join(", ")}, restrictions the tool's files have that a generate of the merged .rulesync/permissions.jsonc would no longer give it, since the import changed the rule generate derived them from.`,
    );
    return result;
  }

  /**
   * `json` without `toolTarget`'s own `permission` block: the document a
   * generate of the shared rules alone, for that tool, starts from (see the
   * `baseline` of {@link mergeImportedJson}). A block that holds no categories
   * (Vibe's) is kept, since it shapes the shared ones.
   */
  static withoutToolScopedPermission({
    json,
    toolTarget,
  }: {
    json: Record<string, unknown>;
    toolTarget: ToolTarget;
  }): Record<string, unknown> {
    const blockKey = PERMISSION_OVERRIDE_KEY_ALIASES[toolTarget] ?? toolTarget;
    const block = json[blockKey];
    if (
      NON_PATTERN_MAP_PERMISSION_OVERRIDE_KEYS.has(blockKey as ToolTarget) ||
      !isRecord(block) ||
      !Object.hasOwn(block, "permission")
    ) {
      return json;
    }
    const { permission: _permission, ...rest } = block;
    return { ...json, [blockKey]: rest };
  }

  /**
   * Warn about the shared `deny` and `ask` rules the tool's own block keeps
   * from it: a block key replaces a shared category for the tool wholesale,
   * so a shared restriction for which the key has no rule at least as strict,
   * on the same pattern or a glob covering it, does not reach the tool. That is how a copy an import put
   * there (see {@link mergeImportedJson}) misses a restriction added to the
   * shared block later. `categoryScope` names the block key of a category.
   */
  warnHiddenSharedRestrictions({
    toolTarget,
    categoryScope = canonicalCategoryScope,
    logger,
  }: {
    toolTarget: ToolTarget;
    categoryScope?: (category: string) => PermissionCategoryScope;
    logger?: Logger;
  }): void {
    const blockKey = PERMISSION_OVERRIDE_KEY_ALIASES[toolTarget] ?? toolTarget;
    const json: Record<string, unknown> = this.json;
    const blockPermission = existingToolBlockPermission({
      existing: json,
      ownOverrideKey: blockKey,
    });
    for (const [category, rules] of Object.entries(this.json.permission)) {
      const key = categoryScope(category).overrideKey;
      if (!Object.hasOwn(blockPermission, key)) {
        continue;
      }
      const blockRules = Object.entries(asPatternRules(blockPermission[key]) ?? {});
      const hidden = Object.entries(rules).filter(
        ([pattern, action]) =>
          action !== "allow" &&
          !blockRules.some(
            ([rule, ruleAction]) =>
              isPermissionAction(ruleAction) &&
              !isStricterAction({ action, existing: ruleAction }) &&
              (rule === pattern || matchesGlob(rule, pattern)),
          ),
      );
      if (hidden.length === 0) {
        continue;
      }
      warnWithFallback(
        logger,
        `The "${blockKey}.permission.${key}" rules replace the shared "permission.${category}" rules for ${toolTarget}, so ${toolTarget} does not get the shared ${hidden.map(([pattern, action]) => `${JSON.stringify(pattern)}: ${action}`).join(", ")}. Add them to "${blockKey}.permission.${key}" if ${toolTarget} should keep them, or delete that key to have ${toolTarget} follow the shared rules.`,
      );
    }
  }

  /**
   * Build the effective permissions config for one tool target by merging the
   * tool-scoped `{toolname}.permission` block over the shared `permission`
   * block, per category (the tool-scoped category replaces the shared one
   * wholesale — mirroring how `{toolname}.hooks` merges per event in
   * `.rulesync/hooks.jsonc`). The consumed `permission` key is stripped from
   * the override block so verbatim-passthrough translators (e.g. the Hermes
   * deep merge or the Codex CLI top-level key whitelist) never see it.
   *
   * Returns the same instance when the target has no tool-scoped canonical
   * `permission` block, or when the target's translator natively consumes its
   * own `permission` override shape (OpenCode / Kilo / Vibe).
   */
  forTarget({
    toolTarget,
    logger,
  }: {
    toolTarget: ToolTarget;
    logger?: Logger;
  }): RulesyncPermissions {
    if (NATIVE_PERMISSION_OVERRIDE_TARGETS.has(toolTarget)) {
      return this;
    }

    const overrideKey = PERMISSION_OVERRIDE_KEY_ALIASES[toolTarget] ?? toolTarget;
    const json: Record<string, unknown> = this.json;

    // A block authored under the alias SOURCE name (e.g. "kiro-cli" instead
    // of "kiro") is not read by anything — surface that instead of silently
    // ignoring it.
    if (overrideKey !== toolTarget && isRecord(json[toolTarget])) {
      logger?.warn(
        `The "${toolTarget}" block in ${join(this.relativeDirPath, this.relativeFilePath)} is ignored. Author it under the "${overrideKey}" key instead (the ${toolTarget} target reads that block).`,
      );
    }
    const overrideBlock = json[overrideKey];
    if (!isRecord(overrideBlock) || !isRecord(overrideBlock.permission)) {
      return this;
    }

    const { permission: toolScopedPermission, ...restOverride } = overrideBlock;
    const merged: Record<string, unknown> = {
      ...json,
      permission: { ...this.json.permission, ...toolScopedPermission },
    };
    if (Object.keys(restOverride).length > 0) {
      merged[overrideKey] = restOverride;
    } else {
      delete merged[overrideKey];
    }

    return new RulesyncPermissions({
      outputRoot: this.outputRoot,
      relativeDirPath: this.relativeDirPath,
      relativeFilePath: this.relativeFilePath,
      fileContent: JSON.stringify(merged, null, 2),
    });
  }
}

/**
 * Targets whose import never writes the override block they share with
 * another target (through `PERMISSION_OVERRIDE_KEY_ALIASES`), because the two
 * read that block from different files. `qodercn` shares the `qoder` block, but
 * in global mode it imports `~/.qoder-cn/` while `qoder` imports `~/.qoder/`:
 * writing Qoder CN values there would make the next `qoder` generate apply
 * them to Qoder too, possibly loosening its settings.
 */
const IMPORT_SKIPS_SHARED_OVERRIDE_BLOCK_TARGETS: ReadonlySet<ToolTarget> = new Set<ToolTarget>([
  "qodercn",
  // Same for `rovo`: it shares the `rovodev` block but imports `~/.rovo/`.
  "rovo",
]);

/** The values of the tool's block to keep; see `ToolPermissions.getOverrideValuesNotRead`. */
export type KeptBlock = (blocks: {
  existing: Record<string, unknown>;
  existingBlock: Record<string, unknown>;
  importedBlock: Record<string, unknown>;
}) => Record<string, unknown>;

/**
 * What an import of the tool reads back from a generate of the existing
 * document; see {@link RulesyncPermissions.mergeImportedJson}.
 */
export type PermissionsImportBaseline = {
  full: unknown;
  fullBlock?: unknown;
  /** How the file behind `full` names its categories, where that depends on the file. */
  fullScope?: ((category: string) => PermissionCategoryScope) | undefined;
  shared: unknown;
};

/**
 * Whether the imported categories are those of the baseline, whatever their
 * order, each from the same key of the tool's file: the same rules read from
 * another key are a change (MiMo Code's `agent` is read from `task` where the
 * file has no `actor`).
 */
function isSameAsBaseline({
  permission,
  baseline,
  categoryScope,
}: {
  permission: unknown;
  baseline: PermissionsImportBaseline | undefined;
  categoryScope: (category: string) => PermissionCategoryScope;
}): boolean {
  if (baseline === undefined || !isDeepStrictEqual(permission, baseline.full)) return false;
  const { fullScope } = baseline;
  return (
    fullScope === undefined ||
    !isRecord(permission) ||
    Object.keys(permission).every(
      (category) => fullScope(category).overrideKey === categoryScope(category).overrideKey,
    )
  );
}

/**
 * The merged document when a tool that applies the last matching rule
 * (`ordered`) changed no permission rule, shared or in its own block, else
 * `undefined`: the existing document with everything else the import carries.
 * The imported rules hold the restrictions generate restated into other keys,
 * which would otherwise go into the block as the tool's own.
 */
function unchangedLastMatchDocument({
  existing,
  imported,
  blockKey,
  baseline,
  categoryScope,
  ordered,
}: {
  existing: Record<string, unknown>;
  imported: Record<string, unknown>;
  blockKey: string;
  baseline: PermissionsImportBaseline | undefined;
  categoryScope: (category: string) => PermissionCategoryScope;
  ordered: boolean;
}): Record<string, unknown> | undefined {
  if (
    !ordered ||
    baseline === undefined ||
    !isSameAsBaseline({ permission: imported.permission, baseline, categoryScope }) ||
    !structuredValuesEquivalent({
      expected: [imported.permission, blockPermissionOf({ json: imported, blockKey })],
      existing: [baseline.full, baseline.fullBlock ?? {}],
      orderedKeyPaths: [[]],
    })
  ) {
    return undefined;
  }
  const { permission: _permission, [blockKey]: importedBlock, ...rest } = imported;
  const { [blockKey]: existingBlock, ...others } = existing;
  const { permission: _blockPermission, ...block } = isRecord(importedBlock) ? importedBlock : {};
  if (isRecord(existingBlock) && Object.hasOwn(existingBlock, "permission")) {
    block.permission = existingBlock.permission;
  }
  return { ...others, ...rest, ...(Object.keys(block).length > 0 && { [blockKey]: block }) };
}

/** Report the override keys a shared-block import did not bring in. */
function warnSkippedSharedOverrideKeys({
  block,
  blockKey,
  toolTarget,
  logger,
}: {
  block: unknown;
  blockKey: string;
  toolTarget: ToolTarget;
  logger?: Logger;
}): void {
  if (!isRecord(block) || Object.keys(block).length === 0) {
    return;
  }
  const keys = Object.keys(block).map((key) => `${blockKey}.${key}`);
  warnWithFallback(
    logger,
    `Importing ${toolTarget} did not import ${keys.join(", ")}: the "${blockKey}" block is shared with the ${blockKey} target, which reads its own settings file, so ${toolTarget}'s values are not written there. Add them under "${blockKey}" by hand if you want them for both targets.`,
  );
}

/**
 * How a tool's `{tool}.permission` block relates to a canonical category its
 * import reads back. Generate overlays the block on the shared categories for
 * that tool alone (in `forTarget`, and in the same per-category overlay the
 * OpenCode, MiMo Code and Kilo translators apply), so a category the block
 * shaped comes back carrying the tool's own rules, which belong in the block
 * rather than in the shared category every other tool reads.
 */
export type PermissionCategoryScope = {
  /**
   * The block key whose value generate writes in place of the shared
   * category, so the imported category is that key's value alone: the
   * category itself where the block names categories canonically, or the
   * tool's own name for it (OpenCode's `task` for `agent`, `<server>_<tool>`
   * for `mcp__<server>__<tool>`).
   */
  overrideKey: string;
  /**
   * Block keys whose rules generate writes beside the shared category's, so
   * the imported category mixes the two: Claude Code writes a `write` path
   * rule as `Edit(...)`, which comes back as `edit`, and Kiro folds `edit`
   * into its `write` settings.
   */
  foldedKeys: readonly string[];
  /**
   * Whether the import can write the category's value into the block besides
   * the category, because the tool needs it there (MiMo Code's `actor` beside
   * a `task` of the block's own). Such a value is no reason to change the
   * shared category where the block had the key already or it is looser.
   */
  isRepeatedInBlock?: boolean;
};

/** Whether `block` holds a category the import repeats there; see `isRepeatedInBlock`. */
function isRepeatedIn({
  block,
  scope,
}: {
  block: Record<string, unknown>;
  scope: PermissionCategoryScope;
}): boolean {
  return scope.isRepeatedInBlock === true && Object.hasOwn(block, scope.overrideKey);
}

/** The scope of a tool whose block names categories canonically and folds none. */
function canonicalCategoryScope(category: string): PermissionCategoryScope {
  return { overrideKey: category, foldedKeys: [] };
}

/**
 * The importing tool's `{toolname}.permission` block in the existing
 * document. Vibe's block maps categories to `sensitive_patterns` objects
 * rather than overlaying rules (see {@link NON_PATTERN_MAP_PERMISSION_OVERRIDE_KEYS}),
 * so it scopes nothing.
 */
function existingToolBlockPermission({
  existing,
  ownOverrideKey,
}: {
  existing: Record<string, unknown>;
  ownOverrideKey: string;
}): Record<string, unknown> {
  if (NON_PATTERN_MAP_PERMISSION_OVERRIDE_KEYS.has(ownOverrideKey as ToolTarget)) {
    return {};
  }
  const block = existing[ownOverrideKey];
  return isRecord(block) && isRecord(block.permission) ? block.permission : {};
}

type RouteContext = {
  toolTarget: ToolTarget;
  blockKey: string;
  skipsSharedBlock: boolean;
  /** Collects the warnings: they say what was imported, so they wait until the merge holds. */
  warnings: string[];
};

/**
 * A block value as pattern rules: OpenCode-family blocks may hold a bare
 * action (`shell: "allow"`), which applies to every pattern.
 */
function asPatternRules(value: unknown): Record<string, unknown> | undefined {
  if (isPermissionAction(value)) {
    return { "*": value };
  }
  return isRecord(value) ? value : undefined;
}

/**
 * Split an imported `permission` block between the shared block and the
 * importing tool's own block (`blockPermission` is that block as the existing
 * document has it):
 *
 * - A category whose {@link PermissionCategoryScope.overrideKey} the block
 *   scopes is the tool's own value and goes back under that key whole.
 * - A category a scoped block key folds into is split by pattern (see
 *   {@link splitFoldedRules}).
 * - A category the import itself put in the tool's block (Amp does) keeps
 *   that value there, and its shared value goes to the shared block.
 * - Any other category goes to the shared block, unless it is looser there
 *   (see {@link loosenedRules}) while the tool has a block: generate shaped
 *   the tool's files with that block, and a block key can come back under
 *   another category's name in ways no mapping lists, so the looser value
 *   is the tool's own as far as rulesync can tell. The shared category is
 *   then kept, and the imported value goes to the block, with a warning. A
 *   tool with no block loosens the shared category, as the import of a
 *   category always did, with a warning.
 */
function routeImportedPermission({
  permission,
  existingShared,
  blockPermission,
  importedBlock,
  categoryScope,
  baseline,
  context,
}: {
  permission: unknown;
  existingShared: Record<string, unknown>;
  blockPermission: Record<string, unknown>;
  importedBlock: unknown;
  categoryScope: (category: string) => PermissionCategoryScope;
  baseline: Record<string, unknown> | undefined;
  context: RouteContext;
}): { shared: unknown; scoped: Record<string, unknown> } {
  if (!isRecord(permission)) {
    return { shared: permission, scoped: {} };
  }
  const shared: Record<string, unknown> = {};
  const scoped: Record<string, unknown> = {};
  const importedBlockPermission =
    isRecord(importedBlock) && isRecord(importedBlock.permission) ? importedBlock.permission : {};
  const sharedScopes = new Map<string, PermissionCategoryScope>();
  for (const [category, rules] of Object.entries(permission)) {
    const scope = categoryScope(category);
    if (
      Object.hasOwn(importedBlockPermission, scope.overrideKey) &&
      !isRepeatedIn({ block: blockPermission, scope })
    ) {
      shared[category] = rules;
      sharedScopes.set(category, scope);
      continue;
    }
    if (Object.hasOwn(blockPermission, scope.overrideKey)) {
      addScopedRules({ scoped, key: scope.overrideKey, rules });
      continue;
    }
    // A key the import wrote into the block itself was read apart, not folded.
    const owners = scope.foldedKeys.filter(
      (key) =>
        Object.hasOwn(blockPermission, key) &&
        !Object.hasOwn(importedBlockPermission, key) &&
        asPatternRules(blockPermission[key]) !== undefined,
    );
    if (owners.length > 0 && isRecord(rules)) {
      const sharedRules = splitFoldedRules({
        rules,
        owners,
        blockPermission,
        existingRules: existingShared[category],
        scoped,
      });
      // Every rule was the block's: an empty category would state that the
      // shared block manages it with no rules, which a generate applies to
      // every other tool.
      if (Object.keys(sharedRules).length === 0) {
        continue;
      }
      shared[category] = sharedRules;
    } else {
      shared[category] = rules;
    }
    sharedScopes.set(category, scope);
  }

  // A key the import writes into the block itself (a tool-only category) is
  // no sign the user shaped the tool's files through the block.
  const hasBlock = Object.keys(blockPermission).some(
    (key) => !Object.hasOwn(importedBlockPermission, key),
  );
  for (const [category, scope] of sharedScopes) {
    const judged =
      baseline === undefined
        ? judgeAgainstShared({
            existing: existingShared[category],
            imported: shared[category],
            hasBlock,
          })
        : judgeAgainstBaseline({
            existing: existingShared[category],
            base: baseline[category],
            imported: shared[category],
          });
    if (judged === undefined) {
      delete shared[category];
      continue;
    }
    const { toolValue, keptShared, loosened } = judged;
    if (loosened.length === 0) {
      shared[category] = toolValue;
      continue;
    }
    if (!hasBlock && !isRepeatedIn({ block: importedBlockPermission, scope })) {
      shared[category] = toolValue;
      warnLoosenedSharedCategory({ category, overrideKey: scope.overrideKey, loosened, context });
      continue;
    }
    if (!context.skipsSharedBlock) {
      addScopedRules({ scoped, key: scope.overrideKey, rules: toolValue });
    }
    if (keptShared === undefined) {
      delete shared[category];
    } else {
      shared[category] = keptShared;
    }
    warnKeptSharedCategory({ category, overrideKey: scope.overrideKey, loosened, context });
  }
  return { shared, scoped: restoreBareActions({ scoped, blockPermission }) };
}

/**
 * What an imported category, compared with the shared one alone, gives: the
 * tool's value (`toolValue`, the imported category), the shared value to keep
 * when it is looser (`keptShared`, `undefined` for the existing one), and the
 * rules that make it looser (see {@link loosenedRules}). Without a block, a new
 * `allow` is the ordinary way to share a rule, so only a stricter shared rule
 * it overrides counts.
 */
function judgeAgainstShared({
  existing,
  imported,
  hasBlock,
}: {
  existing: unknown;
  imported: unknown;
  hasBlock: boolean;
}): { toolValue: unknown; keptShared?: Record<string, unknown>; loosened: string[] } {
  return {
    toolValue: imported,
    loosened: loosenedRules({ existing, imported, absentIsDefault: hasBlock }),
  };
}

/**
 * What an imported category, compared with `base` (the import's reading of
 * the shared category generated alone), gives, or `undefined` when the tool
 * changed nothing in it. The changes (patterns added, changed or removed since
 * `base`) are applied to the existing shared rules, which keeps what the
 * tool's format could not carry: all of them give the tool's value
 * (`toolValue`), the ones that do not loosen it the shared value to keep
 * (`keptShared`) when some do. `loosened` lists what the changes loosen.
 */
function judgeAgainstBaseline({
  existing,
  base,
  imported,
}: {
  existing: unknown;
  base: unknown;
  imported: unknown;
}): { toolValue: unknown; keptShared?: Record<string, unknown>; loosened: string[] } | undefined {
  if (!isRecord(imported)) {
    return { toolValue: imported, loosened: [] };
  }
  const changes = toolChanges({ base, imported });
  if (changes.length === 0) {
    return undefined;
  }
  const toolValue = withChanges({ rules: existing, changes });
  const loosened = loosenedRules({ existing, imported: toolValue, absentIsDefault: true });
  if (loosened.length === 0) {
    return { toolValue, loosened };
  }
  const tightening = changes.filter(
    (change) =>
      loosenedRules({
        existing,
        imported: withChanges({ rules: existing, changes: [change] }),
        absentIsDefault: true,
      }).length === 0,
  );
  const keptShared = withChanges({ rules: existing, changes: tightening });
  return {
    toolValue,
    keptShared: isDeepStrictEqual(keptShared, isRecord(existing) ? existing : {})
      ? undefined
      : keptShared,
    loosened,
  };
}

/** A pattern the tool added or changed (with its action) or removed (`undefined`). */
type ToolChange = [pattern: string, action: unknown];

/** The patterns `imported` adds, changes or removes relative to `base`. */
function toolChanges({
  base,
  imported,
}: {
  base: unknown;
  imported: Record<string, unknown>;
}): ToolChange[] {
  const baseRules = isRecord(base) ? base : {};
  const changes: ToolChange[] = [];
  for (const [pattern, action] of Object.entries(imported)) {
    if (!Object.hasOwn(baseRules, pattern) || !isDeepStrictEqual(baseRules[pattern], action)) {
      changes.push([pattern, action]);
    }
  }
  for (const pattern of Object.keys(baseRules)) {
    if (!Object.hasOwn(imported, pattern)) {
      changes.push([pattern, undefined]);
    }
  }
  return changes;
}

/**
 * `rules` with `changes` applied: a changed pattern keeps its place and a new
 * one comes last, as the edit of the canonical JSONC file writes it anyway.
 * Generate orders the rules for the targets where the last matching rule wins
 * (a stricter rule after the looser ones it overlaps), so the order here does
 * not loosen them.
 */
function withChanges({
  rules,
  changes,
}: {
  rules: unknown;
  changes: readonly ToolChange[];
}): Record<string, unknown> {
  const result: Record<string, unknown> = isRecord(rules) ? { ...rules } : {};
  for (const [pattern, action] of changes) {
    if (action === undefined) {
      delete result[pattern];
    } else {
      result[pattern] = action;
    }
  }
  return result;
}

/**
 * The shared part of a category scoped block keys (`owners`) fold into. Each
 * pattern one of them carried goes back to that key with its imported action,
 * which is the tool's own; a pattern the existing shared category carried
 * too keeps the existing shared action there, since the import cannot tell
 * which of the two the tool's file still reflects. The patterns no owner
 * carried go to the shared category as imported.
 */
function splitFoldedRules({
  rules,
  owners,
  blockPermission,
  existingRules,
  scoped,
}: {
  rules: Record<string, unknown>;
  owners: readonly string[];
  blockPermission: Record<string, unknown>;
  existingRules: unknown;
  scoped: Record<string, unknown>;
}): Record<string, unknown> {
  const sharedRules: Record<string, unknown> = {};
  for (const [pattern, action] of Object.entries(rules)) {
    const patternOwners = owners.filter((key) => {
      const ownerRules = asPatternRules(blockPermission[key]);
      return ownerRules !== undefined && Object.hasOwn(ownerRules, pattern);
    });
    for (const key of patternOwners) {
      addScopedRules({ scoped, key, rules: { [pattern]: action } });
    }
    if (patternOwners.length === 0) {
      sharedRules[pattern] = action;
    } else if (isRecord(existingRules) && Object.hasOwn(existingRules, pattern)) {
      sharedRules[pattern] = existingRules[pattern];
    }
  }
  return sharedRules;
}

/**
 * The rebuilt block keys with a key the existing block held as a bare action
 * (`task: "allow"`) written back that way when its rules are still that one
 * action on `*`.
 */
function restoreBareActions({
  scoped,
  blockPermission,
}: {
  scoped: Record<string, unknown>;
  blockPermission: Record<string, unknown>;
}): Record<string, unknown> {
  const restored: Record<string, unknown> = { ...scoped };
  for (const [key, rules] of Object.entries(scoped)) {
    const original = Object.hasOwn(blockPermission, key) ? blockPermission[key] : undefined;
    if (
      isPermissionAction(original) &&
      isRecord(rules) &&
      Object.keys(rules).length === 1 &&
      isPermissionAction(rules["*"])
    ) {
      restored[key] = rules["*"];
    }
  }
  return restored;
}

/**
 * Add `rules` under `key` of the block being rebuilt. Two imported categories
 * can land on one key (a Claude Code `write` read back both as itself and,
 * through its path rules, as part of `edit`); their patterns are combined,
 * the stricter action winning a pattern both name.
 */
function addScopedRules({
  scoped,
  key,
  rules,
}: {
  scoped: Record<string, unknown>;
  key: string;
  rules: unknown;
}): void {
  const current = scoped[key];
  if (!isRecord(current) || !isRecord(rules)) {
    scoped[key] = rules;
    return;
  }
  const combined: Record<string, unknown> = { ...current };
  for (const [pattern, action] of Object.entries(rules)) {
    const existing = combined[pattern];
    if (
      !Object.hasOwn(combined, pattern) ||
      (isPermissionAction(action) &&
        isPermissionAction(existing) &&
        isStricterAction({ action, existing }))
    ) {
      combined[pattern] = action;
    }
  }
  scoped[key] = combined;
}

/**
 * The rules of `imported` that loosen the `existing` shared category (absent
 * counts as no rules), spelled for a warning:
 *
 * - an existing `deny` or `ask` no imported rule at least as strict keeps, by
 *   the same pattern or one whose glob covers it;
 * - a new imported pattern that a stricter existing glob covers (an `allow`
 *   for `git *` inside an `ask` for `*`);
 * - with `absentIsDefault`, also a new imported `allow` no existing rule
 *   covers: the shared block gave it the default, which no tool reads as
 *   `allow`.
 *
 * A pattern-level reading, not an evaluation of either tool's matching: it is
 * used to report and to keep the shared category, never to change a rule.
 */
function loosenedRules({
  existing,
  imported,
  absentIsDefault,
}: {
  existing: unknown;
  imported: unknown;
  absentIsDefault: boolean;
}): string[] {
  if (!isRecord(imported) || Object.keys(imported).length === 0) {
    return [];
  }
  const existingRules = isRecord(existing) ? existing : {};
  const actionsOf = (rules: Record<string, unknown>): Array<[string, PermissionAction]> =>
    Object.entries(rules).filter((entry): entry is [string, PermissionAction] =>
      isPermissionAction(entry[1]),
    );
  const existingActions = actionsOf(existingRules);
  const restrictions = existingActions.filter(([, action]) => action !== "allow");
  const importedRules = actionsOf(imported);
  const loosened: string[] = [];
  for (const [pattern, action] of restrictions) {
    const kept = importedRules.some(
      ([rule, ruleAction]) =>
        !isStricterAction({ action, existing: ruleAction }) &&
        (rule === pattern || matchesGlob(rule, pattern)),
    );
    if (!kept) {
      const now = Object.hasOwn(imported, pattern) ? imported[pattern] : "no rule";
      loosened.push(`${JSON.stringify(pattern)}: ${action} -> ${String(now)}`);
    }
  }
  for (const [pattern, action] of importedRules) {
    if (Object.hasOwn(existingRules, pattern)) {
      continue;
    }
    const carved = restrictions.find(
      ([restriction, restrictionAction]) =>
        isStricterAction({ action: restrictionAction, existing: action }) &&
        matchesGlob(restriction, pattern),
    );
    if (carved) {
      loosened.push(
        `${JSON.stringify(pattern)}: ${action} inside ${JSON.stringify(carved[0])}: ${carved[1]}`,
      );
    } else if (
      absentIsDefault &&
      action === "allow" &&
      !existingActions.some(
        ([rule, ruleAction]) => ruleAction === "allow" && matchesGlob(rule, pattern),
      )
    ) {
      loosened.push(`${JSON.stringify(pattern)}: no rule -> allow`);
    }
  }
  return loosened;
}

/** Report an import that loosened a shared category every tool reads. */
function warnLoosenedSharedCategory({
  category,
  overrideKey,
  loosened,
  context,
}: {
  category: string;
  overrideKey: string;
  loosened: readonly string[];
  context: RouteContext;
}): void {
  context.warnings.push(
    `Importing ${context.toolTarget} loosened the shared "permission.${category}" rules every tool is generated from (${loosened.join(", ")}). If the looser rules are meant for ${context.toolTarget} alone, move them to "${context.blockKey}.permission.${overrideKey}" and restore the shared rules.`,
  );
}

/**
 * Report a shared category an import left as it was because its looser value
 * may be the tool's own (see {@link routeImportedPermission}).
 */
function warnKeptSharedCategory({
  category,
  overrideKey,
  loosened,
  context,
}: {
  category: string;
  overrideKey: string;
  loosened: readonly string[];
  context: RouteContext;
}): void {
  const target = `${context.blockKey}.permission.${overrideKey}`;
  const destination = context.skipsSharedBlock
    ? `was not imported: the "${context.blockKey}" block is shared with the ${context.blockKey} target, which reads its own settings file`
    : `went to "${target}" instead, where it stays: while it is there, ${context.toolTarget} keeps this copy, which can be lossy where ${context.toolTarget} merges categories, and changes to the shared "permission.${category}" no longer reach ${context.toolTarget}`;
  context.warnings.push(
    `Importing ${context.toolTarget} kept the shared "permission.${category}" rules: the imported ones are looser (${loosened.join(", ")}), and the "${context.blockKey}" block shapes what rulesync generates for ${context.toolTarget}, so they may be its own rules read back under this name. The imported value ${destination}. Move the rules to "permission.${category}" by hand if every tool should get them, or delete "${target}" if ${context.toolTarget} should follow the shared rules.`,
  );
}

/**
 * Put back into the rebuilt block the values `keptBlock` keeps of the
 * existing block, where the import did not give them: the tool's files no
 * longer hold what they were generated into (Amp's generate removes the
 * legacy `amp.permissions`), so the existing values are the only record of
 * them. An object value is filled in entry by entry, so a category the import
 * routed into the block keeps the imported value.
 */
function keepUnreadBlockValues({
  merged,
  existing,
  blockKey,
  keptBlock,
}: {
  merged: Record<string, unknown>;
  existing: Record<string, unknown>;
  blockKey: string;
  keptBlock: KeptBlock | undefined;
}): void {
  if (keptBlock === undefined) {
    return;
  }
  const existingBlock = isRecord(existing[blockKey]) ? existing[blockKey] : {};
  const block: Record<string, unknown> = isRecord(merged[blockKey]) ? { ...merged[blockKey] } : {};
  for (const [key, kept] of Object.entries(
    keptBlock({ existing, existingBlock, importedBlock: block }),
  )) {
    const current = Object.hasOwn(block, key) ? block[key] : undefined;
    if (current === undefined) {
      block[key] = kept;
    } else if (isRecord(current) && isRecord(kept)) {
      block[key] = { ...kept, ...current };
    }
  }
  if (Object.keys(block).length > 0) {
    merged[blockKey] = block;
  }
}

/**
 * The pattern-map `permission` block of `json[blockKey]`, or none for a
 * block of another shape (Vibe's).
 */
function blockPermissionOf({
  json,
  blockKey,
}: {
  json: Record<string, unknown>;
  blockKey: string;
}): Record<string, unknown> {
  const block = json[blockKey];
  return !NON_PATTERN_MAP_PERMISSION_OVERRIDE_KEYS.has(blockKey as ToolTarget) &&
    isRecord(block) &&
    isRecord(block.permission)
    ? block.permission
    : {};
}

/** Whether `action` is stricter than `other`, which counts as none unless it is an action. */
function isStricterThan(action: PermissionAction, other: unknown): boolean {
  return isStricterAction({ action, existing: isPermissionAction(other) ? other : undefined });
}

/**
 * Write into `target[targetKey]` each `deny` and `ask` of `rules` that is
 * stricter than the read-back (`readBackRules`) and than what the target
 * has on the pattern; returns the patterns written.
 */
function putBackRestrictions({
  rules,
  readBackRules,
  target,
  targetKey,
}: {
  rules: Record<string, unknown>;
  readBackRules: Record<string, unknown>;
  target: Record<string, unknown>;
  targetKey: string;
}): string[] {
  const written: string[] = [];
  for (const [pattern, action] of Object.entries(rules)) {
    if (!isPermissionAction(action) || action === "allow") continue;
    const targetRules = asPatternRules(target[targetKey]) ?? {};
    if (
      !isStricterThan(action, readBackRules[pattern]) ||
      !isStricterThan(action, targetRules[pattern])
    ) {
      continue;
    }
    target[targetKey] = { ...targetRules, [pattern]: action };
    written.push(pattern);
  }
  return written;
}

/**
 * The imported `permission` block with the rules the import added itself
 * (`added`, see `ToolPermissions.getAddedRestrictions`) merged into the
 * document's shared rules pattern by pattern: where the document has a
 * stricter rule on the pattern, it is kept, so an added `ask` never replaces
 * a `deny`; and a category holding nothing but added rules keeps the
 * document's other patterns, since the tool said nothing about them. The
 * result is then judged like any other import, so an added rule is never a
 * loosening.
 */
function withStricterExistingRules({
  permission,
  existingShared,
  added,
}: {
  permission: unknown;
  existingShared: unknown;
  added: Record<string, Record<string, PermissionAction>>;
}): unknown {
  if (!isRecord(permission) || !isRecord(existingShared)) {
    return permission;
  }
  const result: Record<string, unknown> = { ...permission };
  for (const [category, addedRules] of Object.entries(added)) {
    const importedRules = result[category];
    const existingRules = asPatternRules(existingShared[category]);
    if (!isRecord(importedRules) || existingRules === undefined) {
      continue;
    }
    const rules: Record<string, unknown> = { ...importedRules };
    for (const pattern of Object.keys(addedRules)) {
      const existingAction = existingRules[pattern];
      const action = rules[pattern];
      if (
        isPermissionAction(existingAction) &&
        isPermissionAction(action) &&
        isStricterAction({ action: existingAction, existing: action })
      ) {
        rules[pattern] = existingAction;
      }
    }
    const onlyAdded = Object.keys(importedRules).every((pattern) =>
      Object.hasOwn(addedRules, pattern),
    );
    if (!onlyAdded) {
      result[category] = rules;
      continue;
    }
    const filled = { ...existingRules, ...rules };
    // Nothing changed: keep the document's own spelling (a bare action).
    result[category] = isDeepStrictEqual(filled, existingRules) ? existingShared[category] : filled;
  }
  return result;
}

/**
 * The tool's imported block, with the shared restrictions a key the import
 * writes there for its own rules would otherwise keep from the tool. Such a
 * key (Amp's `amp.permission["*"]`, say) replaces the shared category for
 * the tool, while the import writes the category's value for the other
 * tools to the shared block beside it, so a `deny` or `ask` the user or
 * another tool's import put in that shared category would no longer reach
 * the tool. Each one goes into the key too, on every import, so a copy an
 * earlier import made stays and a restriction added to the shared category
 * since reaches the key, except:
 *
 * - a key for a category the import does not write to the shared block (a
 *   tool-only key such as OpenCode's `skill`), whose value is the tool's
 *   own setting;
 * - a pattern the key names with any action, or the import carries in the
 *   shared category itself (a restriction it wrote there for the other
 *   tools, which the key keeps from the tool on purpose);
 * - a pattern the baseline has but the import does not, which the tool
 *   removed in its own files.
 *
 * A key holding a bare action, or anything but a pattern map, is left as it
 * is. The rules added are a copy: a later change to the shared category does
 * not reach the key.
 */
function withSharedRestrictions({
  block,
  existingShared,
  importedShared,
  baselineShared,
  categoryScope,
}: {
  block: unknown;
  existingShared: unknown;
  importedShared: unknown;
  baselineShared: unknown;
  categoryScope: (category: string) => PermissionCategoryScope;
}): unknown {
  if (
    !isRecord(block) ||
    !isRecord(block.permission) ||
    !isRecord(existingShared) ||
    !isRecord(importedShared)
  ) {
    return block;
  }
  const permission: Record<string, unknown> = { ...block.permission };
  for (const [category, rules] of Object.entries(existingShared)) {
    const key = categoryScope(category).overrideKey;
    const blockRules = permission[key];
    // Only a pattern map takes rules: Vibe's block holds `sensitive_patterns`.
    if (
      !Object.hasOwn(importedShared, category) ||
      !isRecord(rules) ||
      !isRecord(blockRules) ||
      !Object.values(blockRules).every((action) => isPermissionAction(action))
    ) {
      continue;
    }
    const carried = asPatternRules(importedShared[category]) ?? {};
    const removed = (isRecord(baselineShared) && asPatternRules(baselineShared[category])) || {};
    const added: Record<string, unknown> = { ...blockRules };
    for (const [pattern, action] of Object.entries(rules)) {
      if (
        !isPermissionAction(action) ||
        action === "allow" ||
        Object.hasOwn(blockRules, pattern) ||
        Object.hasOwn(carried, pattern) ||
        Object.hasOwn(removed, pattern)
      ) {
        continue;
      }
      added[pattern] = action;
    }
    permission[key] = added;
  }
  return { ...block, permission };
}

/**
 * The importing tool's own block with the scoped categories put back into its
 * `permission` block, beside any tool-only categories the import itself
 * routed there (OpenCode and Kilo do).
 */
function withScopedPermission({
  block,
  categories,
}: {
  block: unknown;
  categories: Record<string, unknown>;
}): Record<string, unknown> {
  const base = isRecord(block) ? block : {};
  const permission = isRecord(base.permission) ? { ...base.permission } : {};
  // A key the import wrote into the block itself is the tool's own value.
  for (const [key, rules] of Object.entries(categories)) {
    if (!Object.hasOwn(permission, key)) {
      permission[key] = rules;
    }
  }
  return { ...base, permission };
}

/**
 * Report the scoped categories a shared-block import (Qoder CN) left out: the
 * block that scopes them is not its own to write, and the shared block would
 * give them to every tool. A category whose imported value is the block's
 * own is not reported, since nothing was lost.
 */
function warnSkippedScopedCategories({
  categories,
  blockPermission,
  blockKey,
  toolTarget,
  logger,
}: {
  categories: Record<string, unknown>;
  blockPermission: Record<string, unknown>;
  blockKey: string;
  toolTarget: ToolTarget;
  logger?: Logger;
}): void {
  const keys = Object.entries(categories)
    .filter(
      ([category, rules]) =>
        !Object.hasOwn(blockPermission, category) ||
        !isDeepStrictEqual(blockPermission[category], rules),
    )
    .map(([category]) => JSON.stringify(`${blockKey}.permission.${category}`));
  if (keys.length === 0) {
    return;
  }
  warnWithFallback(
    logger,
    `Importing ${toolTarget} did not import ${keys.join(", ")}: the "${blockKey}" block scopes ${keys.length === 1 ? "that category" : "those categories"} to the ${blockKey} target too, which reads its own settings file, and the shared "permission" block would give ${toolTarget}'s values to every tool. Change them under "${blockKey}.permission" by hand if you want them.`,
  );
}

/**
 * Per-category merge used by {@link RulesyncPermissions.mergeImportedJson}. A
 * value that is not a record on either side is taken from the import as is,
 * since there are no categories to merge.
 */
function mergePermissionCategories({
  existing,
  imported,
}: {
  existing: unknown;
  imported: unknown;
}): unknown {
  if (!isRecord(imported)) {
    return imported;
  }
  const merged: Record<string, unknown> = isRecord(existing) ? { ...existing } : {};
  for (const [category, rules] of Object.entries(imported)) {
    if (isRecord(rules) && Object.keys(rules).length === 0 && Object.hasOwn(merged, category)) {
      continue;
    }
    merged[category] = rules;
  }
  return merged;
}

/**
 * Tool-scoped override keys whose `permission` block maps a category to
 * something other than a pattern map. Vibe alone keeps
 * `{ sensitive_patterns: [...] }` objects there, so the keys one level down are
 * field names and the blank-pattern filter must not walk them. The category
 * names above them are still category names, and are filtered like any other.
 *
 * Typed as `ToolTarget` so a renamed target fails to compile here rather than
 * silently stopping to match, which would let the filter start deleting Vibe's
 * fields and reporting them as removed permission patterns. That only holds for
 * targets whose override key is the target name itself: a target that aliases
 * to another key (see `PERMISSION_OVERRIDE_KEY_ALIASES`) would have to be listed
 * under the alias, which this type would reject. None of them is non-pattern-map
 * today, so add that spelling only when one becomes so.
 */
const NON_PATTERN_MAP_PERMISSION_OVERRIDE_KEYS: ReadonlySet<ToolTarget> = new Set<ToolTarget>([
  "vibe",
]);

/**
 * Strip every blank key — category or pattern — from an already-parsed
 * canonical document, reporting how many were dropped from each block.
 *
 * Both the shared `permission` block and every tool-scoped
 * `{toolname}.permission` block are walked, because import produces both:
 * OpenCode and Kilo route their tool-only categories into the tool-scoped block
 * verbatim, so a blank key in the user's own config lands there. A category
 * whose value is not a rules map keeps its value exactly as it is, which is what
 * keeps the tool-native shapes intact — OpenCode's and Kilo's bare action
 * strings (`"external_directory": "deny"`) have no pattern key to inspect, and
 * Kilo's `sandbox` is not a `permission` block at all.
 *
 * Categories are filtered for the same reason patterns are, one level up: the
 * canonical schema rejects a blank category, so reproducing one would write a
 * source file the very next `generate` refuses — and it would refuse the whole
 * file, taking every tool's permissions generation down with it.
 *
 * The patterns inside {@link NON_PATTERN_MAP_PERMISSION_OVERRIDE_KEYS} blocks
 * are left alone: they are field names rather than patterns there. Their
 * category names are still filtered.
 */
function stripBlankPermissionKeys(config: Record<string, unknown>): {
  config: Record<string, unknown>;
  removed: DroppedBlankKeys;
} {
  const patterns = new Map<string, number>();
  const categories = new Map<string, number>();

  const filterBlock = ({
    block,
    blockPath,
    filterPatterns,
  }: {
    block: Record<string, unknown>;
    blockPath: string;
    filterPatterns: boolean;
  }): Record<string, unknown> => {
    const filtered: Record<string, unknown> = {};
    for (const [category, rules] of Object.entries(block)) {
      if (isBlankPermissionKey(category)) {
        categories.set(blockPath, (categories.get(blockPath) ?? 0) + 1);
        continue;
      }
      if (!filterPatterns || !isRecord(rules)) {
        filtered[category] = rules;
        continue;
      }
      const kept: Record<string, unknown> = {};
      for (const [pattern, action] of Object.entries(rules)) {
        if (isBlankPermissionKey(pattern)) {
          const path = `${blockPath}.${category}`;
          patterns.set(path, (patterns.get(path) ?? 0) + 1);
          continue;
        }
        kept[pattern] = action;
      }
      // A category emptied by the filter is dropped rather than kept as `{}`.
      // An empty category reads as "rulesync manages this category and it has
      // no rules", so generate would delete the entries the tool's own config
      // already had. In a tool-scoped block this does trade one reading for
      // another — an absent category inherits the shared block instead of
      // overriding it with nothing — but the alternative destroys rules the
      // user wrote by hand, so it is the one taken here. A category that
      // arrived empty stays, since nothing here changed it.
      if (Object.keys(kept).length === 0 && Object.keys(rules).length > 0) {
        continue;
      }
      filtered[category] = kept;
    }
    return filtered;
  };

  const next: Record<string, unknown> = { ...config };
  if (isRecord(config.permission)) {
    next.permission = filterBlock({
      block: config.permission,
      blockPath: "permission",
      filterPatterns: true,
    });
  }
  for (const [key, value] of Object.entries(config)) {
    if (key === "permission" || !isRecord(value) || !isRecord(value.permission)) {
      continue;
    }
    const permission = filterBlock({
      block: value.permission,
      blockPath: `${key}.permission`,
      filterPatterns: !NON_PATTERN_MAP_PERMISSION_OVERRIDE_KEYS.has(key as ToolTarget),
    });
    // A tool-scoped block the filter emptied loses its `permission` key rather
    // than keeping `"permission": {}`. Generation already ignores an empty
    // override, so the residue only misleads whoever opens the file next; and
    // if nothing else was authored under the tool key, the key goes too.
    const emptiedByFilter =
      Object.keys(permission).length === 0 && Object.keys(value.permission).length > 0;
    if (!emptiedByFilter) {
      next[key] = { ...value, permission };
      continue;
    }
    const { permission: _emptied, ...rest } = value;
    if (Object.keys(rest).length === 0) {
      delete next[key];
      continue;
    }
    next[key] = rest;
  }

  return { config: next, removed: { patterns, categories } };
}

/**
 * Blank keys the filter removed, counted per block: patterns by the
 * `permission.<category>` path they sat under, categories by the block itself.
 */
type DroppedBlankKeys = {
  patterns: Map<string, number>;
  categories: Map<string, number>;
};

const summarizeDroppedCounts = (counts: Map<string, number>): string =>
  // The paths embed category names read from the tool's own config, so they
  // are quoted and control-escaped rather than interpolated raw.
  [...counts.entries()].map(([path, count]) => `${count} in ${JSON.stringify(path)}`).join(", ");

/**
 * Report the dropped keys.
 *
 * Dropping an entry silently is the failure mode a permissions source must not
 * have. A blanket blank pattern can read as "deny everything by default";
 * removing it while keeping the narrower entries beside it leaves an import that
 * grants more than the configuration it came from. The value was not portable
 * either way, but the user has to be told it is gone.
 *
 * `logger` is optional because the import direction (`toRulesyncPermissions`)
 * takes no logger parameter; the shared `fallbackLogger` is configured from the
 * CLI flags and the resolved config, so `silent` is still honored.
 *
 * `sourcePath` names the tool config the keys came out of. A single import run
 * reads many tools, and the block paths alone (`permission.bash`) are the same
 * for all of them, so without it the user is told something was dropped but not
 * from where.
 */
function warnAboutDroppedKeys({
  removed,
  sourcePath,
  logger,
}: {
  removed: DroppedBlankKeys;
  sourcePath?: string;
  logger?: Logger;
}): void {
  const source =
    sourcePath === undefined ? "a tool's permission configuration" : JSON.stringify(sourcePath);

  if (removed.patterns.size > 0) {
    warnWithFallback(
      logger,
      `Dropped blank permission patterns while reading ${source} (${summarizeDroppedCounts(removed.patterns)}). An empty or whitespace-only pattern matches everything, and tools disagree on what it means — some apply it to every command, others ignore it entirely — so it is not carried into the rulesync permissions config. If one of them was a blanket deny, the imported configuration now allows more than the file it came from; re-add it with a real pattern.`,
    );
  }
  if (removed.categories.size > 0) {
    warnWithFallback(
      logger,
      `Dropped blank permission categories while reading ${source} (${summarizeDroppedCounts(removed.categories)}). A category name is how every tool finds the rules underneath it, so an empty or whitespace-only one reaches no tool at all and the rules below it were never going to be generated. Carrying one into the rulesync permissions config would make the next generate refuse the whole file, so it is removed here; re-add those rules under a real category name.`,
    );
  }
}

/**
 * Drop blank permission keys from a canonical document produced by import.
 *
 * The canonical schema rejects a blank pattern and a blank category outright,
 * and every tool that has a blank pattern in its own config already treats it as
 * something other than a real pattern (Roo Code, for instance, keeps only
 * entries passing `cmd.trim().length > 0`). Reproducing either in
 * `.rulesync/permissions.jsonc` would therefore write a source file that the
 * very next `generate` refuses — the whole file, not just that entry — so they
 * are removed here instead, and reported.
 */
function withoutBlankPermissionKeys({
  fileContent,
  sourcePath,
  logger,
}: {
  fileContent: string;
  sourcePath?: string;
  logger?: Logger;
}): string {
  const parsed: unknown = parseJsonc(fileContent);
  if (!isRecord(parsed)) {
    return fileContent;
  }

  const { config, removed } = stripBlankPermissionKeys(parsed);
  if (removed.patterns.size === 0 && removed.categories.size === 0) {
    return fileContent;
  }
  warnAboutDroppedKeys({ removed, sourcePath, logger });
  return JSON.stringify(config, null, 2);
}

/**
 * The same filter over an already-parsed document, for callers that validate a
 * canonical block before it is ever serialized. Hermes Agent stores its
 * rulesync provenance inside its own config and parses it back on import; left
 * unfiltered, one blank pattern or category would fail `safeParse` and discard
 * the entire provenance block without a word.
 */
export function withoutBlankPermissionKeysIn({
  config,
  sourcePath,
  logger,
}: {
  config: Record<string, unknown>;
  sourcePath?: string;
  logger?: Logger;
}): Record<string, unknown> {
  const { config: filtered, removed } = stripBlankPermissionKeys(config);
  if (removed.patterns.size === 0 && removed.categories.size === 0) {
    return config;
  }
  warnAboutDroppedKeys({ removed, sourcePath, logger });
  return filtered;
}

/**
 * Targets whose tool-scoped `permission` override uses tool-native semantics
 * consumed directly by their translator (bare action strings / tool-only
 * categories for OpenCode and Kilo, `sensitive_patterns` objects for Vibe).
 * The central canonical merge must not touch those blocks.
 */
const NATIVE_PERMISSION_OVERRIDE_TARGETS: ReadonlySet<ToolTarget> = new Set([
  "opencode",
  "opencodev1",
  "kilo",
  "mimocode",
  "vibe",
]);

/** The tool-scoped blocks a tool that applies the last matching rule reads in key order. */
const LAST_MATCH_OVERRIDE_KEYS: readonly ToolTarget[] = [
  "opencode",
  "opencodev1",
  "mimocode",
  "kilo",
];

/**
 * Targets that read their tool-scoped override from a differently named key:
 * Kiro IDE/CLI share the `kiro` block (they write the same agent config),
 * Hermes Agent's established override key is `hermes`, and Qoder CN shares
 * Qoder's `qoder` block.
 */
export const PERMISSION_OVERRIDE_KEY_ALIASES: Partial<Record<ToolTarget, string>> = {
  "kiro-cli": "kiro",
  "kiro-ide": "kiro",
  hermesagent: "hermes",
  // Qoder CN writes Qoder's settings shape (and the same project file), so it
  // reads the `qoder` block.
  qodercn: "qoder",
  // Rovo CLI writes Rovo Dev's `toolPermissions` block, so it reads the
  // `rovodev` block.
  rovo: "rovodev",
};
