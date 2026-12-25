import type { DeletedPath, KeyOperation } from "../../lib/orphan-sweep.js";
import { AiFile, AiFileFromFileParams, AiFileParams } from "../../types/ai-file.js";
import type { ToolFile } from "../../types/tool-file.js";
import { isTargetedByTargets, type ToolTarget } from "../../types/tool-targets.js";
import { toPosixPath } from "../../utils/file.js";
import type { Logger } from "../../utils/logger.js";
import { diffSharedConfigOwnedKeys } from "../shared/shared-config-gateway.js";
import type { RulesyncCommand } from "./rulesync-command.js";

export type ToolCommandFromRulesyncCommandParams = Omit<
  AiFileParams,
  "fileContent" | "relativeFilePath" | "relativeDirPath"
> & {
  rulesyncCommand: RulesyncCommand;
  /** Used to report frontmatter a target drops or rewrites during generation. */
  logger?: Logger;
  /** See `getWriteBlockReason`'s `runToolTargets` in the commands processor. */
  runToolTargets?: readonly ToolTarget[];
};

export type ToolCommandFromFileParams = AiFileFromFileParams;

export type ToolCommandSettablePaths = {
  relativeDirPath: string;
};

export type ToolCommandAfterOrphanSweepParams = {
  outputRoot: string;
  global: boolean;
  dryRun: boolean;
  logger: Logger;
  existingFiles: AiFile[];
  generatedFiles: AiFile[];
  /** What this sweep removed, or would remove under `--check`. */
  removedPaths: readonly DeletedPath[];
};

export type ToolCommandIndexBlockingOrphanSweepParams = Omit<
  ToolCommandAfterOrphanSweepParams,
  "dryRun" | "removedPaths"
>;

/**
 * What a {@link ToolCommand.afterOrphanSweep} hook wrote (or would write under
 * `--dry-run`/`--check`), so the run's mutation plan lists it like any other
 * write: `paths` relative to the output root with `/` separators, and the
 * keys those writes add, change or remove.
 */
export type ToolCommandAfterOrphanSweepResult = {
  paths: string[];
  keyOperations: KeyOperation[];
};

/**
 * The {@link ToolCommandAfterOrphanSweepResult} of rewriting one shared config
 * file from `existingContent` to `newContent`. Computed from the same two
 * contents in a dry run and a real one, as `FeatureProcessor.writeAiFiles`
 * does, so a preview reports exactly what the run it previews writes.
 */
export function describeAfterOrphanSweepWrite({
  relativePath,
  existingContent,
  newContent,
}: {
  relativePath: string;
  existingContent: string;
  newContent: string;
}): ToolCommandAfterOrphanSweepResult {
  const path = toPosixPath(relativePath);
  return {
    paths: [path],
    keyOperations: diffSharedConfigOwnedKeys({
      fileKey: path,
      existingContent,
      newContent,
    }).map(({ action, key, keyPath }) => ({ action, path, key, keyPath })),
  };
}

export type ToolCommandForDeletionParams = {
  outputRoot?: string;
  relativeDirPath: string;
  relativeFilePath: string;
  global?: boolean;
};

/**
 * Abstract base class for AI development tool-specific command formats.
 *
 * ToolCommand serves as an intermediary between RulesyncCommand (internal format)
 * and specific tool command formats (e.g., Claude Code, Roo Code, Gemini CLI).
 *
 * It provides a consistent interface for:
 * - Converting from RulesyncCommand to tool-specific format
 * - Converting from tool-specific format back to RulesyncCommand
 * - Loading commands directly from tool-specific files
 *
 * Concrete implementations should handle:
 * - Tool-specific frontmatter structure and validation
 * - Tool-specific file naming conventions
 * - Tool-specific body content formatting
 */
export abstract class ToolCommand extends AiFile {
  static getSettablePaths(): ToolCommandSettablePaths {
    throw new Error("Please implement this method in the subclass.");
  }

  /**
   * Load a command from a tool-specific file path.
   *
   * This method should:
   * 1. Read the file content
   * 2. Parse tool-specific frontmatter format
   * 3. Validate the parsed data
   * 4. Return a concrete ToolCommand instance
   *
   * @param params - Parameters including the file path to load
   * @returns Promise resolving to a concrete ToolCommand instance
   */
  static async fromFile(_params: ToolCommandFromFileParams): Promise<ToolCommand> {
    throw new Error("Please implement this method in the subclass.");
  }

  /**
   * Create a minimal instance for deletion purposes.
   * This method does not read or parse file content, making it safe to use
   * even when files have old/incompatible formats.
   *
   * @param params - Parameters including the file path
   * @returns A concrete ToolCommand instance with minimal data for deletion
   */
  static forDeletion(_params: ToolCommandForDeletionParams): ToolCommand {
    throw new Error("Please implement this method in the subclass.");
  }

  /**
   * Optional hook for tools whose commands are not purely one-file-per-command
   * (e.g. Rovo Dev's `prompts.yml` manifest that indexes every saved-prompt
   * content file). Given the full set of ToolCommand instances just generated
   * for this target, returns any additional shared/aggregate files that must
   * be written alongside them. Most tools don't need this and inherit the
   * empty default (mirrors `ToolHooks.getAuxiliaryFiles`).
   */
  static async getAuxiliaryFiles(_params: {
    toolCommands: ToolCommand[];
    outputRoot?: string;
    global?: boolean;
    forDeletion?: boolean;
    logger?: Logger;
  }): Promise<ToolFile[]> {
    return [];
  }

  /**
   * Optional hook asked before the processor sweeps this target's orphaned
   * command files, for a tool with an index that has to follow the sweep (Rovo
   * Dev's `prompts.yml`). Returns the path of the index when it cannot be
   * updated, having warned why: the orphans then stay where they are, and the
   * run reports the index as refused, so a later run still finds both. Most
   * tools don't need this and inherit the default.
   */
  static async findIndexBlockingOrphanSweep(
    _params: ToolCommandIndexBlockingOrphanSweepParams,
  ): Promise<string | undefined> {
    return undefined;
  }

  /**
   * Optional hook run once the processor has swept this target's orphaned
   * command files, for shared config outside them that must follow the sweep
   * (e.g. Goose's `slash_commands` registrations, Hermes Agent's commands
   * plugin switch, Rovo Dev's `prompts.yml` entries). Returns what it wrote (or
   * would write under `--dry-run`) so the mutation plan lists it. Most tools
   * don't need this and inherit the no-op default.
   */
  static async afterOrphanSweep(
    _params: ToolCommandAfterOrphanSweepParams,
  ): Promise<ToolCommandAfterOrphanSweepResult> {
    return { paths: [], keyOperations: [] };
  }

  /**
   * Convert a RulesyncCommand to the tool-specific command format.
   *
   * This method should:
   * 1. Extract relevant data from the RulesyncCommand
   * 2. Transform frontmatter to tool-specific format
   * 3. Transform body content if needed
   * 4. Return a concrete ToolCommand instance
   *
   * @param params - Parameters including the RulesyncCommand to convert
   * @returns A concrete ToolCommand instance
   */
  static fromRulesyncCommand(_params: ToolCommandFromRulesyncCommandParams): ToolCommand {
    throw new Error("Please implement this method in the subclass.");
  }

  /**
   * Convert this tool-specific command back to a RulesyncCommand.
   *
   * This method should:
   * 1. Transform tool-specific frontmatter to RulesyncCommand format
   * 2. Transform body content if needed
   * 3. Return a RulesyncCommand instance
   *
   * @param options.logger Reports what the import cannot carry over as written.
   * @returns A RulesyncCommand instance
   */
  abstract toRulesyncCommand(options?: { logger?: Logger }): RulesyncCommand;

  /**
   * Check if this tool is targeted by a RulesyncCommand based on its targets field.
   * Subclasses should override this to provide specific targeting logic.
   *
   * @param rulesyncCommand - The RulesyncCommand to check
   * @returns True if this tool is targeted by the command
   */
  static isTargetedByRulesyncCommand(_rulesyncCommand: RulesyncCommand): boolean {
    throw new Error("Please implement this method in the subclass.");
  }

  /**
   * Default implementation for checking if a tool is targeted by a RulesyncCommand.
   * Checks if the command's targets include the tool target or a wildcard.
   *
   * @param params - Parameters including the RulesyncCommand and tool target
   * @returns True if the tool target is included in the command's targets
   */
  protected static isTargetedByRulesyncCommandDefault({
    rulesyncCommand,
    toolTarget,
  }: {
    rulesyncCommand: RulesyncCommand;
    toolTarget: ToolTarget;
  }): boolean {
    return isTargetedByTargets({ targets: rulesyncCommand.getFrontmatter().targets, toolTarget });
  }
}
