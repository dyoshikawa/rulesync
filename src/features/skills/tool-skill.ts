import { join } from "node:path";

import { AGENTSMD_SKILLS_DIR_PATH } from "../../constants/agentsmd-paths.js";
import { AMP_SKILLS_GLOBAL_DIR, AMP_SKILLS_NATIVE_GLOBAL_DIR } from "../../constants/amp-paths.js";
import { SKILL_FILE_NAME } from "../../constants/general.js";
import { RULESYNC_SKILLS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { AiDir, ValidationResult } from "../../types/ai-dir.js";
import { isTargetedByTargets, ToolTarget } from "../../types/tool-targets.js";
import { stripControlCharacters } from "../../utils/control-characters.js";
import { formatError } from "../../utils/error.js";
import { fileExists, readFileContent, toPosixPath } from "../../utils/file.js";
import { parseFrontmatterWithYamlRepair } from "../../utils/frontmatter.js";
import type { Logger } from "../../utils/logger.js";
import * as v from "../../utils/valibot.js";
import { RulesyncSkill, RulesyncSkillFrontmatterInput, SkillFile } from "./rulesync-skill.js";

export type ToolSkillFromRulesyncSkillParams = {
  outputRoot?: string;
  rulesyncSkill: RulesyncSkill;
  validate?: boolean;
  global?: boolean;
  /**
   * Optional so subclasses that have nothing to report can ignore it. Used to
   * surface lossy conversions and spec violations that must not fail the run
   * (e.g. a skill name that conformant Agent Skills clients would reject).
   */
  logger?: Logger;
  /**
   * The output directory the processor resolved through the tool's optional
   * `resolveSettablePaths` hook. Only tools that declare that hook receive it;
   * the others always write to `getSettablePaths({ global }).relativeDirPath`.
   */
  relativeDirPath?: string;
};

export type ToolSkillSettablePaths = {
  /** Primary output and first import root (highest precedence when the same skill name exists in multiple roots). */
  relativeDirPath: string;
  /** Extra directories to scan for import and deletion (e.g. Rovo Dev `.agents/skills/` alongside `.rovodev/skills/`). */
  alternativeSkillRoots?: string[];
  /** Extra read-only discovery roots that generation and orphan deletion must not manage. */
  importOnlySkillRoots?: Array<
    | string
    | {
        outputRoot: string;
        relativeDirPath: string;
      }
  >;
};

/** Ordered skill directory roots: primary first. */
export function toolSkillSearchRoots(paths: ToolSkillSettablePaths): string[] {
  return [paths.relativeDirPath, ...(paths.alternativeSkillRoots ?? [])];
}

/**
 * Skill roots that every tool scanning them imports leniently (skip-and-warn
 * per skill) instead of failing fast, regardless of the tool's own
 * `lenientImport` flag.
 *
 * - The Agent Skills interoperability roots: project `.agents/skills/`, global
 *   `~/.agents/skills/` (same relative path, home output root), and Amp's
 *   global equivalent `~/.config/agents/skills/`. Foreign-authored —
 *   potentially non-conformant — skills are the most likely to live here, so
 *   they are imported leniently per the Agent Skills client-implementation
 *   guide, while each tool keeps fail-fast behavior for its own native root.
 *   https://agentskills.io/client-implementation/adding-skills-support
 * - Amp's read-only global discovery root `~/.config/amp/skills/`, which is not
 *   an interop root but follows the same skip-and-warn rule.
 *
 * Other import-only roots (e.g. GitLab Duo's legacy skills root, Kimi Code's
 * shared root) are not listed here and stay fail-fast.
 */
const LENIENT_IMPORT_SKILL_ROOTS: ReadonlySet<string> = new Set([
  toPosixPath(AGENTSMD_SKILLS_DIR_PATH),
  toPosixPath(AMP_SKILLS_GLOBAL_DIR),
  toPosixPath(AMP_SKILLS_NATIVE_GLOBAL_DIR),
]);

/**
 * The one spec violation both sides of the conversion report. Generation warns
 * about it before writing the file; import warns about it because a conformant
 * client would skip the skill entirely, and a user who never sees that has no
 * reason to fix it.
 */
export const EMPTY_SKILL_DESCRIPTION_VIOLATION =
  "`description` is required and must not be empty; conformant clients skip a skill without one";

/**
 * Called by a loader when the skill file it read has an empty `description`,
 * with the path of that file. The loader only reports the fact: whether the
 * skill is really imported is decided later (a schema or directory-name
 * mismatch, a tool's own skip, a shadowed duplicate can still drop it), so the
 * warning is left to the caller that knows — `SkillsProcessor.loadToolDirs`,
 * once the skill is claimed.
 */
export type OnEmptySkillDescription = (skillFilePath: string) => void;

/**
 * Tell `onEmptyDescription` about a skill read from disk whose `description` is
 * empty. This lives on the read rather than on any one tool class because
 * several targets share one `.agents/skills` tree: which of them reports the
 * skill must not depend on which target the user happened to enable. Every
 * loader calls it — the directory loader (`loadSkillDirContent`) and the
 * flat-file one — so the form a tool stores its skills in does not decide
 * whether the problem is reported either.
 */
export function reportEmptyLoadedDescription({
  skillFilePath,
  description,
  onEmptyDescription,
}: {
  skillFilePath: string;
  description: unknown;
  onEmptyDescription: OnEmptySkillDescription | undefined;
}): void {
  if (typeof description !== "string" || description.length > 0) {
    return;
  }
  onEmptyDescription?.(skillFilePath);
}

/**
 * The warning for a skill that is imported although the file it was read from
 * has an empty `description`. Only for a skill that really is imported: the
 * text says so.
 */
export function emptyLoadedDescriptionWarning(skillFilePath: string): string {
  return `${stripControlCharacters(toPosixPath(skillFilePath))}: ${EMPTY_SKILL_DESCRIPTION_VIOLATION}. Rulesync imports it anyway so the content is not lost; fill it in before relying on this skill.`;
}

export function isLenientImportSkillRoot(relativeDirPath: string): boolean {
  return LENIENT_IMPORT_SKILL_ROOTS.has(toPosixPath(relativeDirPath));
}

/** Ordered import roots: managed roots first, followed by read-only discovery roots. */
export function toolSkillImportRoots(
  paths: ToolSkillSettablePaths,
): Array<string | { outputRoot: string; relativeDirPath: string }> {
  return [...toolSkillSearchRoots(paths), ...(paths.importOnlySkillRoots ?? [])];
}

export type ToolSkillFromDirParams = {
  outputRoot?: string;
  relativeDirPath?: string;
  dirName: string;
  global?: boolean;
  /** See {@link OnEmptySkillDescription}. */
  onEmptyDescription?: OnEmptySkillDescription;
};

export type ToolSkillFromFlatFileParams = {
  outputRoot?: string;
  relativeDirPath: string;
  relativeFilePath: string;
  global?: boolean;
  /** See {@link OnEmptySkillDescription}. */
  onEmptyDescription?: OnEmptySkillDescription;
};

export type ToolSkillForDeletionParams = {
  outputRoot?: string;
  relativeDirPath: string;
  dirName: string;
  global?: boolean;
};

/**
 * Common data loaded from a skill directory.
 * Used by loadSkillDirContent to return parsed file data.
 */
type LoadedSkillDirContent = {
  outputRoot: string;
  relativeDirPath: string;
  dirName: string;
  frontmatter: Record<string, unknown>;
  body: string;
  otherFiles: SkillFile[];
  global: boolean;
};

/** Validated constructor params built from a loaded skill directory. */
type StandardSkillParams<T> = {
  outputRoot: string;
  relativeDirPath: string;
  dirName: string;
  frontmatter: T;
  body: string;
  otherFiles: SkillFile[];
  validate: true;
  global: boolean;
};

/**
 * Abstract base class for AI development tool-specific skill formats.
 *
 * ToolSkill extends AiDir to inherit directory management and security features.
 * It serves as an intermediary between RulesyncSkill (internal format)
 * and specific tool skill formats (e.g., Claude Code).
 *
 * Unlike ToolCommand and ToolSubagent which are file-based, ToolSkill represents
 * a directory structure containing SKILL.md and other skill files.
 *
 * It provides a consistent interface for:
 * - Converting from RulesyncSkill to tool-specific format
 * - Converting from tool-specific format back to RulesyncSkill
 * - Loading skills directly from tool-specific directories
 *
 * Concrete implementations should handle:
 * - Tool-specific frontmatter structure and validation
 * - Tool-specific directory naming conventions
 * - Tool-specific skill file formats
 */
export abstract class ToolSkill extends AiDir {
  /**
   * Get the settable paths for this tool's skill directories.
   *
   * @param options - Optional configuration including global mode
   * @returns Object containing the relative directory path
   */
  static getSettablePaths(_options?: { global?: boolean }): ToolSkillSettablePaths {
    throw new Error("Please implement this method in the subclass.");
  }

  /**
   * Load a skill from a tool-specific directory.
   *
   * This method should:
   * 1. Read the SKILL.md file content
   * 2. Parse tool-specific frontmatter format
   * 3. Validate the parsed data
   * 4. Collect other skill files in the directory
   * 5. Return a concrete ToolSkill instance
   *
   * @param params - Parameters including the skill directory name
   * @returns Promise resolving to a concrete ToolSkill instance
   */
  static async fromDir(_params: ToolSkillFromDirParams): Promise<ToolSkill> {
    throw new Error("Please implement this method in the subclass.");
  }

  /**
   * Create a minimal instance for deletion purposes.
   * This method does not read or parse directory content, making it safe to use
   * even when skill files have old/incompatible formats.
   */
  static forDeletion(_params: ToolSkillForDeletionParams): ToolSkill {
    throw new Error("Please implement this method in the subclass.");
  }

  /**
   * Convert a RulesyncSkill to the tool-specific skill format.
   *
   * This method should:
   * 1. Extract relevant data from the RulesyncSkill
   * 2. Transform frontmatter to tool-specific format
   * 3. Transform body content if needed
   * 4. Preserve other skill files
   * 5. Return a concrete ToolSkill instance
   *
   * @param params - Parameters including the RulesyncSkill to convert
   * @returns A concrete ToolSkill instance
   */
  static fromRulesyncSkill(_params: ToolSkillFromRulesyncSkillParams): ToolSkill {
    throw new Error("Please implement this method in the subclass.");
  }

  /**
   * Convert this tool-specific skill back to a RulesyncSkill.
   *
   * This method should:
   * 1. Transform tool-specific frontmatter to RulesyncSkill format
   * 2. Transform body content if needed
   * 3. Preserve other skill files
   * 4. Return a RulesyncSkill instance
   *
   * @returns A RulesyncSkill instance
   */
  abstract toRulesyncSkill(): RulesyncSkill;

  /**
   * The target a subclass is generated for. When it is set, the default
   * `isTargetedByRulesyncSkill` checks a skill's `targets` against it. Static
   * fields are inherited, so a subclass that has a target of its own must
   * declare it rather than rely on its parent's.
   */
  protected static readonly toolTarget: ToolTarget | undefined = undefined;

  /**
   * The common `toRulesyncSkill` tail: a RulesyncSkill in the rulesync skills
   * directory that carries this skill's directory name, body and other files
   * with the given frontmatter.
   */
  protected toRulesyncSkillWith(
    frontmatter: RulesyncSkillFrontmatterInput,
    { outputRoot = this.outputRoot }: { outputRoot?: string } = {},
  ): RulesyncSkill {
    return new RulesyncSkill({
      outputRoot,
      relativeDirPath: RULESYNC_SKILLS_RELATIVE_DIR_PATH,
      dirName: this.getDirName(),
      frontmatter,
      body: this.getBody(),
      otherFiles: this.getOtherFiles(),
      validate: true,
      global: this.global,
    });
  }

  /**
   * Check if this tool is targeted by a RulesyncSkill.
   *
   * @param rulesyncSkill - The RulesyncSkill to check
   * @returns True if this tool should use the skill
   */
  static isTargetedByRulesyncSkill(rulesyncSkill: RulesyncSkill): boolean {
    if (this.toolTarget === undefined) {
      throw new Error("Please implement this method in the subclass.");
    }
    return this.isTargetedByRulesyncSkillDefault({ rulesyncSkill, toolTarget: this.toolTarget });
  }

  protected static isTargetedByRulesyncSkillDefault({
    rulesyncSkill,
    toolTarget,
  }: {
    rulesyncSkill: RulesyncSkill;
    toolTarget: ToolTarget;
  }): boolean {
    return isTargetedByTargets({ targets: rulesyncSkill.getFrontmatter().targets, toolTarget });
  }

  /**
   * Identity used to resolve duplicates across discovery roots during import.
   * Most tools identify a skill by its directory name.
   */
  getImportIdentity(): string {
    return this.getDirName();
  }

  /**
   * Load and parse skill directory content.
   * This is a helper method that handles the common logic of reading SKILL.md,
   * parsing frontmatter, and collecting other files.
   *
   * Subclasses should call this method and then validate the frontmatter
   * against their specific schema.
   *
   * When `frontmatterSchema` is given, the frontmatter is validated against it
   * right after parsing, before the other files are collected, so an invalid
   * skill fails without reading them.
   *
   * An empty `description` is handed to `onEmptyDescription` rather than warned
   * about here: the skill can still be dropped after this load.
   *
   * @param params - Parameters including settablePaths callback to get tool-specific paths
   * @returns Parsed skill directory content
   */
  protected static async loadSkillDirContent({
    outputRoot = process.cwd(),
    relativeDirPath,
    dirName,
    global = false,
    getSettablePaths,
    frontmatterSchema,
    onEmptyDescription,
  }: ToolSkillFromDirParams & {
    getSettablePaths: (options: { global: boolean }) => ToolSkillSettablePaths;
    frontmatterSchema?: v.GenericSchema<unknown, Record<string, unknown>>;
  }): Promise<LoadedSkillDirContent> {
    const settablePaths = getSettablePaths({ global });
    const actualRelativeDirPath = relativeDirPath ?? settablePaths.relativeDirPath;
    const skillDirPath = join(outputRoot, actualRelativeDirPath, dirName);
    const skillFilePath = join(skillDirPath, SKILL_FILE_NAME);

    if (!(await fileExists(skillFilePath))) {
      throw new Error(`${SKILL_FILE_NAME} not found in ${skillDirPath}`);
    }

    const fileContent = await readFileContent(skillFilePath);
    const { frontmatter: rawFrontmatter, body: content } = parseFrontmatterWithYamlRepair(
      fileContent,
      skillFilePath,
    );

    let frontmatter = rawFrontmatter;
    if (frontmatterSchema) {
      const result = v.safeParse(frontmatterSchema, rawFrontmatter);
      if (!result.success) {
        throw new Error(`Invalid frontmatter in ${skillFilePath}: ${formatError(result.error)}`);
      }
      frontmatter = result.data;
    }

    reportEmptyLoadedDescription({
      skillFilePath,
      description: frontmatter.description,
      onEmptyDescription,
    });

    const otherFiles = await this.collectOtherFiles(
      outputRoot,
      actualRelativeDirPath,
      dirName,
      SKILL_FILE_NAME,
    );

    return {
      outputRoot,
      relativeDirPath: actualRelativeDirPath,
      dirName,
      frontmatter,
      body: content.trim(),
      otherFiles,
      global,
    };
  }

  /** The SKILL.md body, or an empty string when the main file is missing. */
  getBody(): string {
    return this.mainFile?.body ?? "";
  }

  /**
   * The common `validate()` body: the SKILL.md main file must exist and its
   * frontmatter must satisfy the tool's schema.
   */
  protected validateMainFileFrontmatter(schema: v.GenericSchema): ValidationResult {
    const result = this.safeParseMainFileFrontmatter(schema);
    return result.success ? { success: true, error: null } : result;
  }

  /**
   * Like `validateMainFileFrontmatter`, and additionally requires the
   * frontmatter `name` to match the skill directory name.
   */
  protected validateMainFileFrontmatterAndDirName(
    schema: v.GenericSchema<unknown, { name: string }>,
  ): ValidationResult {
    const result = this.safeParseMainFileFrontmatter(schema);
    if (!result.success) {
      return result;
    }

    if (result.data.name !== this.getDirName()) {
      return {
        success: false,
        error: new Error(
          `${this.getDirPath()}: frontmatter name (${result.data.name}) must match directory name (${this.getDirName()})`,
        ),
      };
    }

    return { success: true, error: null };
  }

  private safeParseMainFileFrontmatter<T>(
    schema: v.GenericSchema<unknown, T>,
  ): { success: true; data: T } | { success: false; error: Error } {
    if (!this.mainFile) {
      return {
        success: false,
        error: new Error(`${this.getDirPath()}: ${SKILL_FILE_NAME} file does not exist`),
      };
    }

    const result = v.safeParse(schema, this.mainFile.frontmatter);
    if (!result.success) {
      return {
        success: false,
        error: new Error(
          `Invalid frontmatter in ${this.getDirPath()}: ${formatError(result.error)}`,
        ),
      };
    }

    return { success: true, data: result.data };
  }

  /**
   * Parse the frontmatter returned by `loadSkillDirContent` against the
   * tool's schema, throwing with the SKILL.md path when it does not match.
   */
  protected static parseLoadedFrontmatter<T>({
    schema,
    loaded,
  }: {
    schema: v.GenericSchema<unknown, T>;
    loaded: LoadedSkillDirContent;
  }): T {
    const result = v.safeParse(schema, loaded.frontmatter);
    if (!result.success) {
      const skillDirPath = join(loaded.outputRoot, loaded.relativeDirPath, loaded.dirName);
      throw new Error(
        `Invalid frontmatter in ${join(skillDirPath, SKILL_FILE_NAME)}: ${formatError(result.error)}`,
      );
    }
    return result.data;
  }

  /**
   * Like `parseLoadedFrontmatter`, and additionally requires the frontmatter
   * `name` to match the skill directory name.
   */
  protected static parseLoadedFrontmatterMatchingDirName<T extends { name: string }>({
    schema,
    loaded,
  }: {
    schema: v.GenericSchema<unknown, T>;
    loaded: LoadedSkillDirContent;
  }): T {
    const frontmatter = this.parseLoadedFrontmatter({ schema, loaded });
    if (frontmatter.name !== loaded.dirName) {
      const skillFilePath = join(
        loaded.outputRoot,
        loaded.relativeDirPath,
        loaded.dirName,
        SKILL_FILE_NAME,
      );
      throw new Error(
        `Frontmatter name (${frontmatter.name}) must match directory name (${loaded.dirName}) in ${skillFilePath}`,
      );
    }
    return frontmatter;
  }

  /**
   * The common `fromDir` body: load the skill directory (resolving the default
   * root from the class's own `getSettablePaths`), parse its frontmatter
   * against the tool's schema, and return validated constructor params.
   */
  protected static async loadStandardSkillParams<T>({
    params,
    schema,
  }: {
    params: ToolSkillFromDirParams;
    schema: v.GenericSchema<unknown, T>;
  }): Promise<StandardSkillParams<T>> {
    return this.loadSkillParamsWith({
      params,
      parse: (loaded) => this.parseLoadedFrontmatter({ schema, loaded }),
    });
  }

  /**
   * Like `loadStandardSkillParams`, and additionally requires the frontmatter
   * `name` to match the skill directory name.
   */
  protected static async loadStandardSkillParamsMatchingDirName<T extends { name: string }>({
    params,
    schema,
  }: {
    params: ToolSkillFromDirParams;
    schema: v.GenericSchema<unknown, T>;
  }): Promise<StandardSkillParams<T>> {
    return this.loadSkillParamsWith({
      params,
      parse: (loaded) => this.parseLoadedFrontmatterMatchingDirName({ schema, loaded }),
    });
  }

  private static async loadSkillParamsWith<T>({
    params,
    parse,
  }: {
    params: ToolSkillFromDirParams;
    parse: (loaded: LoadedSkillDirContent) => T;
  }): Promise<StandardSkillParams<T>> {
    const loaded = await this.loadSkillDirContent({
      ...params,
      getSettablePaths: (options) => this.getSettablePaths(options),
    });

    const frontmatter = parse(loaded);

    return {
      outputRoot: loaded.outputRoot,
      relativeDirPath: loaded.relativeDirPath,
      dirName: loaded.dirName,
      frontmatter,
      body: loaded.body,
      otherFiles: loaded.otherFiles,
      validate: true,
      global: loaded.global,
    };
  }

  /**
   * The common `forDeletion` body: constructor params for a minimal,
   * unvalidated instance that never reads the directory content.
   */
  protected static forDeletionParams({
    outputRoot = process.cwd(),
    relativeDirPath,
    dirName,
    global = false,
  }: ToolSkillForDeletionParams): {
    outputRoot: string;
    relativeDirPath: string;
    dirName: string;
    frontmatter: { name: string; description: string };
    body: string;
    otherFiles: SkillFile[];
    validate: false;
    global: boolean;
  } {
    return {
      outputRoot,
      relativeDirPath,
      dirName,
      frontmatter: { name: "", description: "" },
      body: "",
      otherFiles: [],
      validate: false,
      global,
    };
  }

  protected requireMainFileFrontmatter(): Record<string, unknown> {
    if (!this.mainFile?.frontmatter) {
      throw new Error(`Frontmatter is not defined in ${join(this.relativeDirPath, this.dirName)}`);
    }
    return this.mainFile.frontmatter;
  }
}
