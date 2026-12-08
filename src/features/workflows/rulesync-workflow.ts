import { join } from "node:path";

import { RULESYNC_WORKFLOWS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import type { ValidationResult } from "../../types/ai-file.js";
import { RulesyncFile, type RulesyncFileFromFileParams } from "../../types/rulesync-file.js";
import { readFileContent } from "../../utils/file.js";

/** File extension of a workflow script. */
export const WORKFLOW_FILE_EXTENSION = ".js";

// A saved workflow must begin with `export const meta = { name, description }`;
// Claude Code reads the command name from `meta.name`.
// @see https://code.claude.com/docs/en/workflows#edit-a-saved-script
const WORKFLOW_META_EXPORT_PATTERN = /\bexport\s+const\s+meta\s*=/;

/**
 * Whether a workflow script declares the `export const meta` block Claude Code
 * reads the command name from.
 */
export function hasWorkflowMetaExport(content: string): boolean {
  return WORKFLOW_META_EXPORT_PATTERN.test(content);
}

type RulesyncWorkflowSettablePaths = {
  relativeDirPath: string;
};

/**
 * A workflow script under `.rulesync/workflows/<name>.js`. Workflows are plain
 * JavaScript with no frontmatter, so the file is carried byte for byte: there
 * is nothing to convert and no per-target selection.
 */
export class RulesyncWorkflow extends RulesyncFile {
  static getSettablePaths(): RulesyncWorkflowSettablePaths {
    return { relativeDirPath: RULESYNC_WORKFLOWS_RELATIVE_DIR_PATH };
  }

  validate(): ValidationResult {
    return { success: true, error: null };
  }

  static async fromFile({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
  }: RulesyncFileFromFileParams): Promise<RulesyncWorkflow> {
    const dirPath = relativeDirPath ?? this.getSettablePaths().relativeDirPath;
    const fileContent = await readFileContent(join(outputRoot, dirPath, relativeFilePath));
    return new RulesyncWorkflow({
      outputRoot,
      relativeDirPath: dirPath,
      relativeFilePath,
      fileContent,
    });
  }
}
