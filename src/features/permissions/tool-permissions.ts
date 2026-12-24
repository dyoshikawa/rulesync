import type { AiFileFromFileParams, AiFileParams, ValidationResult } from "../../types/ai-file.js";
import type { PermissionAction, PermissionsConfig } from "../../types/permissions.js";
import { ToolFile } from "../../types/tool-file.js";
import type { Logger } from "../../utils/logger.js";
import { type PermissionCategoryScope, RulesyncPermissions } from "./rulesync-permissions.js";

export type ToolPermissionsFromRulesyncPermissionsParams = Omit<
  AiFileParams,
  "fileContent" | "relativeFilePath" | "relativeDirPath"
> & {
  rulesyncPermissions: RulesyncPermissions;
  logger?: Logger;
  global?: boolean;
};

export type ToolPermissionsSettablePaths = {
  relativeDirPath: string;
  relativeFilePath: string;
};

export type ToolPermissionsFromFileParams = Pick<
  AiFileFromFileParams,
  "outputRoot" | "validate"
> & {
  global?: boolean;
  /**
   * Lets an adapter report what it read, e.g. that a value came out of a
   * machine-local overrides file the import is about to make committable.
   */
  logger?: Logger;
};

/**
 * Inputs for a factory's optional `getAuxiliaryFiles` hook, which returns the
 * companion files written next to the main permissions file.
 */
export type ToolPermissionsAuxiliaryFilesParams = {
  outputRoot: string;
  config: PermissionsConfig;
  global: boolean;
  logger: Logger;
};

export abstract class ToolPermissions extends ToolFile {
  static getSettablePaths(_options?: { global?: boolean }): ToolPermissionsSettablePaths {
    throw new Error("Please implement this method in the subclass.");
  }

  /**
   * The keys of this tool's `{tool}.permission` block a canonical category
   * read back from the tool's files can carry rules of (see
   * {@link PermissionCategoryScope}), so a re-import returns them to that
   * block rather than to the shared one. By default the block names each
   * category canonically and generate folds no block key into another
   * category; a translator that does either overrides this.
   */
  static importedCategoryScope(category: string): PermissionCategoryScope {
    return { overrideKey: category, foldedKeys: [] };
  }

  /**
   * {@link ToolPermissions.importedCategoryScope} for the categories read from
   * this file, where the key one came from depends on the file.
   */
  getImportedCategoryScope(category: string): PermissionCategoryScope {
    return (this.constructor as typeof ToolPermissions).importedCategoryScope(category);
  }

  validate(): ValidationResult {
    return { success: true, error: null };
  }

  /**
   * Permission settings live in a tool's shared settings/config file, which
   * also carries settings rulesync does not own (other features' keys, user
   * preferences), so the permissions feature never deletes it outright;
   * retracting rules happens through an in-place merge instead.
   */
  override isDeletable(): boolean {
    return false;
  }

  static fromRulesyncPermissions(
    _params: ToolPermissionsFromRulesyncPermissionsParams,
  ): ToolPermissions | Promise<ToolPermissions> {
    throw new Error("Please implement this method in the subclass.");
  }

  /**
   * `logger` lets a translator report source content it cannot import; most
   * translators do not need it.
   */
  abstract toRulesyncPermissions(params?: { logger?: Logger }): RulesyncPermissions;

  /**
   * What an import reads from this file once written: `toRulesyncPermissions`
   * of the file as `fromFile` would load it. A translator whose `fromFile`
   * reshapes the file before reading it (OpenCode V2) overrides this, so a
   * generated file can be read back in memory (see
   * `PermissionsProcessor.readBackGenerated`).
   */
  toImportedRulesyncPermissions(params?: {
    logger?: Logger;
    /** The shared categories the file was generated for. */
    categories?: readonly string[];
  }): RulesyncPermissions {
    return this.toRulesyncPermissions(params);
  }

  /**
   * The values of the tool's own block in `.rulesync/permissions.jsonc`
   * (`existingBlock`) this file gives no reading of, because what they are
   * generated into cannot be read back. An import keeps them instead of
   * dropping them with the rest of the block. `existing` is the
   * whole document, and `importedBlock` the block as the import leaves it. None
   * by default.
   */
  getOverrideValuesNotRead(_params: {
    existing: Record<string, unknown>;
    existingBlock: Record<string, unknown>;
    importedBlock: Record<string, unknown>;
  }): Record<string, unknown> {
    return {};
  }

  /**
   * The `deny` and `ask` rules `toRulesyncPermissions` writes to the shared
   * block beyond what the tool's own rules say there, by category and
   * pattern: restrictions the import adds so that the other tools do not get
   * what the tool kept from itself (Amp's fail-closed reading of an entry the
   * canonical model cannot carry, and its copies, counters and `ask` caps for
   * files outside the project). The merge never lets one replace a stricter
   * rule the document has on that pattern, nor counts it as a loosening.
   * None by default.
   */
  getAddedRestrictions(): Record<string, Record<string, PermissionAction>> {
    return {};
  }

  /**
   * The keys of this file's `permission` map in the order the tool reads them,
   * for a tool that applies the last matching rule across keys and within each
   * key (OpenCode and its forks): the order decides which rule wins there, so
   * an import keeps it (see `keepLastMatchOrder`). `undefined`, the default,
   * for a tool whose rules do not depend on the order `toRulesyncPermissions`
   * gives them.
   */
  getLastMatchKeyOrder(): readonly string[] | undefined {
    return undefined;
  }

  protected toRulesyncPermissionsDefault({
    fileContent,
    outputRoot = this.outputRoot,
  }: {
    fileContent: string;
    outputRoot?: string;
  }): RulesyncPermissions {
    return RulesyncPermissions.fromImportedFileContent({
      outputRoot,
      fileContent,
      sourcePath: this.getRelativePathFromCwd(),
    });
  }

  static async fromFile(_params: ToolPermissionsFromFileParams): Promise<ToolPermissions> {
    throw new Error("Please implement this method in the subclass.");
  }
}
