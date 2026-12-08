import { join } from "node:path";

import {
  TAKT_CONFIG_FILE_NAME,
  TAKT_DIR,
  TAKT_RULES_DIR_PATH,
} from "../../constants/takt-paths.js";
import { ValidationResult } from "../../types/ai-file.js";
import { ToolFile } from "../../types/tool-file.js";
import { readFileContentOrNull, toPosixPath } from "../../utils/file.js";
import type { Logger } from "../../utils/logger.js";
import { isPlainObject } from "../../utils/type-guards.js";
import {
  applySharedConfigPatch,
  parseSharedConfig,
  TAKT_CONFIG_SHARED_FILE_KEY,
} from "../shared/shared-config-gateway.js";

/** The `config.yaml` key holding Takt's interactive assistant settings. */
export const TAKT_ASSISTANT_KEY = "assistant";

/** The list of files Takt loads into every interactive assistant conversation. */
const TAKT_INIT_FILES_KEY = "init_files";

/**
 * Limits Takt enforces on `assistant.init_files` when it loads the project
 * config; going past any of them makes Takt fail with a configuration error.
 * @see https://github.com/nrslib/takt/blob/main/docs/configuration.md
 */
export const TAKT_INIT_FILES_MAX_COUNT = 16;
export const TAKT_INIT_FILE_MAX_BYTES = 256 * 1024;
export const TAKT_INIT_FILES_MAX_TOTAL_BYTES = 1024 * 1024;

/**
 * Entries under the policies facet are rulesync's: that directory holds the
 * generated rule files, so the subset is rebuilt on every generate and an entry
 * for a deleted rule does not linger (Takt fails on a missing path). Every
 * other entry is the user's and passes through untouched.
 */
const MANAGED_PREFIX = `${toPosixPath(TAKT_RULES_DIR_PATH)}/`;

function isManagedEntry(entry: string): boolean {
  return toPosixPath(entry).replace(/^\.\//u, "").startsWith(MANAGED_PREFIX);
}

/**
 * Takt's `assistant.init_files` in the project `.takt/config.yaml` (Takt
 * 0.42.0+), written by the rules feature.
 *
 * Takt never discovers instruction files on its own: the listed files are the
 * only project context its interactive assistant (`takt` planning, instruct
 * and retry conversations) receives, and "when unset or empty, TAKT does not
 * auto-discover `CLAUDE.md`, `AGENTS.md`, `TAKT.md`, or other files". Without
 * this registration, the policy facets rulesync generates reach workflow steps
 * only, and only when a step names them.
 *
 * Only the policies facet (`.takt/facets/policies/*.md`, the default home of a
 * rule) is registered. `output-contracts` are report templates and
 * `workflow-rules` are injected into workflow steps, so neither is assistant
 * context.
 *
 * The key is project-only upstream, so nothing is written at global scope.
 * Takt's limits (16 files, 256 KiB per file, 1 MiB in total) are applied to
 * the rulesync entries: an entry that would break one is left out with a
 * warning instead of producing a config Takt refuses to load. Entries the user
 * wrote come first and count toward the file limit; their sizes are not
 * checked.
 *
 * The rules feature owns the `assistant` key in the shared config, but it
 * rebuilds it from the existing file, so sibling settings such as
 * `assistant.formal_spec` are carried over.
 *
 * @see https://github.com/nrslib/takt/blob/main/docs/configuration.md
 */
export class TaktAssistantInitFiles extends ToolFile {
  static getSettablePaths(): { relativeDirPath: string; relativeFilePath: string } {
    return { relativeDirPath: TAKT_DIR, relativeFilePath: TAKT_CONFIG_FILE_NAME };
  }

  /**
   * Register the generated rule files. Returns `null` when there is nothing to
   * write: global scope, or no rule to register and no config file to clean up.
   */
  static async fromInstructions({
    outputRoot = process.cwd(),
    instructions,
    instructionByteLengths,
    validate = true,
    global = false,
    logger,
  }: {
    outputRoot?: string;
    instructions: string[];
    instructionByteLengths?: ReadonlyMap<string, number>;
    validate?: boolean;
    global?: boolean;
    logger?: Logger;
  }): Promise<TaktAssistantInitFiles | null> {
    if (global) {
      return null;
    }
    const { relativeDirPath, relativeFilePath } = this.getSettablePaths();
    const filePath = join(outputRoot, relativeDirPath, relativeFilePath);
    const existingContent = await readFileContentOrNull(filePath);
    const managed = instructions.filter(isManagedEntry).toSorted();

    if (existingContent === null && managed.length === 0) {
      return null;
    }

    const config = parseSharedConfig({
      format: "yaml",
      fileContent: existingContent ?? "",
      filePath,
      invalidRootPolicy: "error",
    });
    const existingAssistant = config[TAKT_ASSISTANT_KEY];
    const assistant: Record<string, unknown> = isPlainObject(existingAssistant)
      ? { ...existingAssistant }
      : {};
    const existingEntries = Array.isArray(assistant[TAKT_INIT_FILES_KEY])
      ? (assistant[TAKT_INIT_FILES_KEY] as unknown[])
      : [];
    const preserved = [
      ...new Set(
        existingEntries.filter((entry) => typeof entry !== "string" || !isManagedEntry(entry)),
      ),
    ];

    const registered = this.applyTaktLimits({
      managed,
      preservedCount: preserved.length,
      instructionByteLengths,
      logger,
    });

    const initFiles = [...new Set([...preserved, ...registered])];
    if (initFiles.length > 0) {
      assistant[TAKT_INIT_FILES_KEY] = initFiles;
    } else {
      delete assistant[TAKT_INIT_FILES_KEY];
    }

    if (existingAssistant === undefined && Object.keys(assistant).length === 0) {
      // Nothing registered and nothing to retract: leave the file alone.
      return null;
    }

    return new TaktAssistantInitFiles({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      fileContent: applySharedConfigPatch({
        fileKey: TAKT_CONFIG_SHARED_FILE_KEY,
        feature: "rules",
        existingContent: existingContent ?? "",
        // An `assistant` block left with no key at all is retracted instead
        // of written as `{}`.
        patch: { [TAKT_ASSISTANT_KEY]: Object.keys(assistant).length > 0 ? assistant : undefined },
        filePath,
        logger,
      }),
      validate,
    });
  }

  private static applyTaktLimits({
    managed,
    preservedCount,
    instructionByteLengths,
    logger,
  }: {
    managed: string[];
    preservedCount: number;
    instructionByteLengths: ReadonlyMap<string, number> | undefined;
    logger: Logger | undefined;
  }): string[] {
    const registered: string[] = [];
    let totalBytes = 0;
    for (const entry of managed) {
      const bytes = instructionByteLengths?.get(entry) ?? 0;
      if (bytes > TAKT_INIT_FILE_MAX_BYTES) {
        logger?.warn(
          `Takt rules: ${entry} is larger than the 256 KiB Takt allows per assistant.init_files ` +
            `entry, so it is not registered for the interactive assistant.`,
        );
        continue;
      }
      if (preservedCount + registered.length >= TAKT_INIT_FILES_MAX_COUNT) {
        logger?.warn(
          `Takt rules: Takt allows at most ${TAKT_INIT_FILES_MAX_COUNT} assistant.init_files ` +
            `entries, so ${entry} is not registered for the interactive assistant.`,
        );
        continue;
      }
      if (totalBytes + bytes > TAKT_INIT_FILES_MAX_TOTAL_BYTES) {
        logger?.warn(
          `Takt rules: registering ${entry} would take the rulesync assistant.init_files entries ` +
            `past the 1 MiB Takt allows in total, so it is not registered for the interactive assistant.`,
        );
        continue;
      }
      totalBytes += bytes;
      registered.push(entry);
    }
    return registered;
  }

  /** config.yaml holds the rest of Takt's settings; it is never swept. */
  override isDeletable(): boolean {
    return false;
  }

  validate(): ValidationResult {
    return { success: true, error: null };
  }
}
