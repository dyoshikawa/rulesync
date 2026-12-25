import { AiFileFromFileParams, AiFileParams } from "../../types/ai-file.js";
import { ToolFile } from "../../types/tool-file.js";
import { isTargetedByTargets, ToolTarget } from "../../types/tool-targets.js";
import { formatError } from "../../utils/error.js";
import { type Logger, warnWithFallback } from "../../utils/logger.js";
import { isPlainObject } from "../../utils/type-guards.js";
import * as v from "../../utils/valibot.js";
import { RulesyncSubagent } from "./rulesync-subagent.js";

export type ToolSubagentFromRulesyncSubagentParams = Omit<
  AiFileParams,
  "fileContent" | "relativeFilePath"
> & {
  rulesyncSubagent: RulesyncSubagent;
  global?: boolean;
  /** Used to report frontmatter a target drops or rewrites during generation. */
  logger?: Logger;
};

export type ToolSubagentSettablePaths = {
  relativeDirPath: string;
  /**
   * Additional directories to scan when *importing* subagents, beyond
   * `relativeDirPath`. Generation and orphan deletion always target only
   * `relativeDirPath`; these extra roots are read-only discovery locations
   * (e.g. Junie also reads the cross-tool `.agents/` directory). Omitted by
   * tools that have a single subagent directory.
   */
  importDirPaths?: Array<
    | string
    | {
        outputRoot: string;
        relativeDirPath: string;
      }
  >;
  /**
   * Set when a tool's subagents all live in one file rather than in a
   * directory of per-agent files (e.g. Pool's `settings.yaml`). Consumers that
   * would otherwise assume the whole directory is rulesync's — the gitignore
   * and shared-file derivations, for one — use it to narrow to that single
   * file.
   */
  relativeFilePath?: string;
};

export type ToolSubagentFromFileParams = AiFileFromFileParams & {
  global?: boolean;
  /** Receives the warnings of a tool whose file may carry entries it skips. */
  logger?: Logger;
};

export type ToolSubagentForDeletionParams = {
  outputRoot?: string;
  relativeDirPath: string;
  relativeFilePath: string;
  global?: boolean;
};
/**
 * Parse the tool frontmatter built from a Rulesync subagent, failing with
 * `Invalid <toolTarget> subagent frontmatter in <rulesync file>: <details>`.
 */
export function parseGeneratedSubagentFrontmatter<TSchema extends v.GenericSchema>({
  schema,
  frontmatter,
  toolTarget,
  rulesyncSubagent,
}: {
  schema: TSchema;
  frontmatter: unknown;
  toolTarget: ToolTarget;
  rulesyncSubagent: RulesyncSubagent;
}): v.InferOutput<TSchema> {
  const result = v.safeParse(schema, frontmatter);
  if (!result.success) {
    throw new Error(
      `Invalid ${toolTarget} subagent frontmatter in ${rulesyncSubagent.getRelativeFilePath()}: ${formatError(result.error)}`,
    );
  }
  return result.data;
}

export abstract class ToolSubagent extends ToolFile {
  /**
   * Read the `<toolTarget>:` section of a Rulesync subagent. A section that is
   * not a mapping (a string, a list, a number, ...) is ignored with a warning
   * instead of spreading its characters or array indices into the generated
   * frontmatter. Adapters must read their tool section through this helper
   * rather than `frontmatter[toolTarget] ?? {}`.
   */
  protected static getToolSectionForTarget({
    rulesyncSubagent,
    toolTarget,
    sectionKey = toolTarget,
    logger,
  }: Pick<ToolSubagentFromRulesyncSubagentParams, "rulesyncSubagent" | "logger"> & {
    toolTarget: ToolTarget;
    /** The section read, when it is not named after the target (`rovo` reads `rovodev`). */
    sectionKey?: ToolTarget;
  }): Record<string, unknown> {
    const section: unknown = rulesyncSubagent.getFrontmatter()[sectionKey];
    if (section === undefined || section === null) return {};
    if (!isPlainObject(section)) {
      warnWithFallback(
        logger,
        `Subagent ${rulesyncSubagent.getRelativeFilePath()} has a "${sectionKey}" section that is ` +
          `not a mapping; ignoring it for ${toolTarget}.`,
      );
      return {};
    }
    return section;
  }

  static getSettablePaths(): ToolSubagentSettablePaths {
    throw new Error("Please implement this method in the subclass.");
  }

  static async fromFile(_params: ToolSubagentFromFileParams): Promise<ToolSubagent> {
    throw new Error("Please implement this method in the subclass.");
  }

  /**
   * Create a minimal instance for deletion purposes.
   * This method does not read or parse file content, making it safe to use
   * even when files have old/incompatible formats.
   */
  static forDeletion(_params: ToolSubagentForDeletionParams): ToolSubagent {
    throw new Error("Please implement this method in the subclass.");
  }

  static fromRulesyncSubagent(_params: ToolSubagentFromRulesyncSubagentParams): ToolSubagent {
    throw new Error("Please implement this method in the subclass.");
  }

  abstract toRulesyncSubagent(): RulesyncSubagent;

  /** Identity used to resolve duplicate imports across discovery roots. */
  getImportIdentity(): string {
    return this.getRelativeFilePath();
  }

  /**
   * Optional: the ID the tool gives this generated agent, for tools where it
   * can differ from the file path (e.g. OpenCode V2's `name` override). The
   * processor warns when two generated agents resolve to the same ID.
   */
  getGeneratedAgentId?(): string | undefined;

  /**
   * Optional fan-out hook for tools whose native format aggregates several
   * subagents into one file (e.g. Roo's `.roomodes`). When implemented, the
   * processor uses it during import so one tool file yields N rulesync
   * subagents. Tools with a one-file-per-subagent layout omit it.
   */
  toRulesyncSubagents?(): RulesyncSubagent[];

  static isTargetedByRulesyncSubagent(_rulesyncSubagent: RulesyncSubagent): boolean {
    throw new Error("Please implement this method in the subclass.");
  }

  protected static isTargetedByRulesyncSubagentDefault({
    rulesyncSubagent,
    toolTarget,
  }: {
    rulesyncSubagent: RulesyncSubagent;
    toolTarget: ToolTarget;
  }): boolean {
    return isTargetedByTargets({ targets: rulesyncSubagent.getFrontmatter().targets, toolTarget });
  }

  protected static filterToolSpecificSection(
    rawSection: Record<string, unknown>,
    excludeFields: string[],
  ): Record<string, unknown> {
    const filtered: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(rawSection)) {
      if (!excludeFields.includes(key)) {
        filtered[key] = value;
      }
    }
    return filtered;
  }
}
