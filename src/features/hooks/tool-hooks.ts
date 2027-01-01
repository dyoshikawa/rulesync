import { join } from "node:path";

import {
  RULESYNC_HOOKS_FILE_NAME,
  RULESYNC_RELATIVE_DIR_PATH,
} from "../../constants/rulesync-paths.js";
import type { AiFileFromFileParams, AiFileParams, ValidationResult } from "../../types/ai-file.js";
import { ToolFile } from "../../types/tool-file.js";
import { quoteForLog } from "../../utils/control-characters.js";
import { formatError } from "../../utils/error.js";
import { readFileContentOrNull, toPosixPath } from "../../utils/file.js";
import type { Logger } from "../../utils/logger.js";
import { isRecord } from "../../utils/type-guards.js";
import { buildHooksOwnershipLockFile, type OwnedHookRef } from "./hooks-ownership-lock.js";
import { RulesyncHooks } from "./rulesync-hooks.js";

export type ToolHooksParams = AiFileParams & {
  /**
   * What this instance's hooks list claims as rulesync-generated, recorded so
   * the next run can retract a hook that is no longer defined. Set only by
   * adapters that support preservation, and only when it is enabled.
   */
  ownedHookRefs?: readonly OwnedHookRef[];
};

export type ToolHooksFromRulesyncHooksParams = Omit<
  AiFileParams,
  "fileContent" | "relativeFilePath" | "relativeDirPath"
> & {
  rulesyncHooks: RulesyncHooks;
  /**
   * Keep handlers in the destination file that rulesync did not generate,
   * instead of replacing the list. Off by default; adapters that do not
   * support it ignore it.
   */
  preserveUnowned?: boolean;
  /**
   * Adapters warn through this about what a conversion cannot represent. The
   * processor passes its own logger, so a warning an adapter emits reaches the
   * user rather than only the tests that construct one.
   */
  logger?: Logger;
};

export type ToolHooksFromFileParams = Pick<
  AiFileFromFileParams,
  "outputRoot" | "validate" | "global"
> & {
  /**
   * Lets an adapter report what it read, e.g. that a value came out of a
   * machine-local overrides file the import is about to make committable.
   */
  logger?: Logger;
};

export type ToolHooksForDeletionParams = {
  outputRoot?: string;
  relativeDirPath: string;
  relativeFilePath: string;
  global?: boolean;
};

export type ToolHooksSettablePaths = {
  relativeDirPath: string;
  relativeFilePath: string;
};

export abstract class ToolHooks extends ToolFile {
  private readonly ownedHookRefs: readonly OwnedHookRef[] | undefined;

  constructor(params: ToolHooksParams) {
    super({
      ...params,
      validate: true,
    });

    this.ownedHookRefs = params.ownedHookRefs;

    if (params.validate) {
      const result = this.validate();
      if (!result.success) {
        throw result.error;
      }
    }
  }

  /** Hooks files carry no schema of their own to check; adapters that do override this. */
  validate(): ValidationResult {
    return { success: true, error: null };
  }

  /**
   * The ownership record for this destination, or nothing when preservation is
   * off — in which case rulesync owns the whole list and needs no record.
   */
  getOwnershipLockFiles(): ToolFile[] {
    if (this.ownedHookRefs === undefined) {
      return [];
    }
    return [
      buildHooksOwnershipLockFile({
        outputRoot: this.getOutputRoot(),
        relativeDirPath: this.getRelativeDirPath(),
        owned: this.ownedHookRefs,
      }),
    ];
  }

  /**
   * Whether the adapter can keep handlers it did not generate. Destinations
   * rulesync owns outright (plugin bundles) must answer `false`: there is no
   * third party writing into them, and preserving there would only make
   * removals impossible.
   */
  static supportsPreserveUnowned(): boolean {
    return false;
  }

  /**
   * Whether the adapter keeps handlers it did not generate when
   * `preserveUnownedHooks` is not set in the config file. Only a destination
   * the tool itself also writes hooks into, and that rulesync started writing
   * after `preserveUnownedHooks` existed (Codebuff's `~/.agents/hooks.json`),
   * answers `true`; an explicit `false` still replaces the hook list.
   */
  static preservesUnownedByDefault(): boolean {
    return false;
  }

  static getSettablePaths(_options?: { global?: boolean }): ToolHooksSettablePaths {
    throw new Error("Please implement this method in the subclass.");
  }

  /**
   * `forConversion` marks a `rulesync convert`, whose result goes to another
   * tool's generator: a hook an import files under this tool's override block
   * has to be in the shared block as well to reach that tool.
   */
  abstract toRulesyncHooks(options?: { logger?: Logger; forConversion?: boolean }): RulesyncHooks;

  protected toRulesyncHooksDefault({
    fileContent = undefined,
    outputRoot = this.outputRoot,
  }: {
    fileContent?: string;
    outputRoot?: string;
  } = {}): RulesyncHooks {
    return new RulesyncHooks({
      outputRoot,
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: RULESYNC_HOOKS_FILE_NAME,
      fileContent: fileContent ?? this.fileContent,
    });
  }

  /**
   * Parse this file's content, rethrowing a failure with the tool's display
   * name and the file path so an import names the file it could not read.
   */
  protected parseFileContentOrThrow<T>({
    displayName,
    sourcePath,
    parse,
  }: {
    displayName: string;
    sourcePath?: string;
    parse: (fileContent: string) => T;
  }): T {
    try {
      const parsed = parse(this.getFileContent());
      if (!isRecord(parsed)) {
        throw new Error("Expected a JSON object");
      }
      return parsed;
    } catch (error) {
      const path = toPosixPath(
        sourcePath ?? join(this.getRelativeDirPath(), this.getRelativeFilePath()),
      );
      throw new Error(
        `Failed to parse ${displayName} hooks content in ${quoteForLog(path)}: ${formatError(error)}`,
        { cause: error },
      );
    }
  }

  /**
   * `new this(params)` for the concrete adapter the static method was called
   * on; the cast is what an abstract class needs to be constructed through
   * `this`, and lives in one place.
   */
  protected static instantiate(params: ToolHooksParams): ToolHooks {
    const ctor = this as unknown as new (p: ToolHooksParams) => ToolHooks;
    return new ctor(params);
  }

  /** What {@link fromFile} reads when the hooks file does not exist. */
  protected static getMissingFileContent(): string {
    return '{"hooks":{}}';
  }

  /** The content of the instance {@link forDeletion} builds. */
  protected static getDeletionFileContent(): string {
    return JSON.stringify({ hooks: {} }, null, 2);
  }

  /**
   * Reads the hooks file at the settable path, or {@link getMissingFileContent}
   * when it is absent. Adapters that read more than one file override this.
   */
  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
    global = false,
  }: ToolHooksFromFileParams): Promise<ToolHooks> {
    const paths = this.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const fileContent = (await readFileContentOrNull(filePath)) ?? this.getMissingFileContent();
    return this.instantiate({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent,
      validate,
    });
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
  }: ToolHooksForDeletionParams): ToolHooks {
    return this.instantiate({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      fileContent: this.getDeletionFileContent(),
      validate: false,
    });
  }

  /**
   * Extra files to write next to the hooks file. By default that is the
   * ownership lock, which only an adapter that preserved unowned handlers
   * records (see {@link getOwnershipLockFiles}).
   */
  static async getAuxiliaryFiles({
    toolHooks,
  }: {
    outputRoot?: string;
    global?: boolean;
    /** The instance just built, for adapters whose extra files derive from it. */
    toolHooks?: ToolHooks;
    logger?: Logger;
  } = {}): Promise<ToolFile[]> {
    return toolHooks instanceof this ? toolHooks.getOwnershipLockFiles() : [];
  }

  /**
   * Extra files the deletion sweep may remove, for adapters that write more
   * than their settable path. Kept separate from {@link getAuxiliaryFiles},
   * which may legitimately return a shared user-owned config file.
   */
  static async getDeletableAuxiliaryFiles(_params: {
    outputRoot?: string;
    global?: boolean;
    /** Set when this run generates no hooks for the target, to report a file kept. */
    logger?: Logger;
  }): Promise<ToolFile[]> {
    return [];
  }
}
