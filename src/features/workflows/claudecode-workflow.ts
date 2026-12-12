import { join } from "node:path";

import { CLAUDECODE_WORKFLOWS_DIR_PATH } from "../../constants/claudecode-paths.js";
import { getClaudecodeRelativeDirPath } from "../../utils/claudecode-config-dir.js";
import { readFileContent } from "../../utils/file.js";
import { WORKFLOW_FILE_EXTENSION } from "./rulesync-workflow.js";
import {
  replaceWorkflowFileExtension,
  ToolWorkflow,
  type ToolWorkflowForDeletionParams,
  type ToolWorkflowFromFileParams,
  type ToolWorkflowFromRulesyncWorkflowParams,
  type ToolWorkflowSettablePaths,
} from "./tool-workflow.js";

/**
 * Claude Code saved workflows: `.claude/workflows/<name>.js` in the project,
 * `~/.claude/workflows/<name>.js` for the user. Claude Code names the command
 * after the script's `meta.name`, not the file name.
 * @see https://code.claude.com/docs/en/workflows#save-the-workflow-for-reuse
 */
export class ClaudecodeWorkflow extends ToolWorkflow {
  static override getSettablePaths({
    global,
  }: { global?: boolean } = {}): ToolWorkflowSettablePaths {
    // `CLAUDE_CONFIG_DIR` relocates `~/.claude/workflows/` in global scope.
    return {
      relativeDirPath: getClaudecodeRelativeDirPath({
        global,
        relativeDirPath: CLAUDECODE_WORKFLOWS_DIR_PATH,
      }),
    };
  }

  static fromRulesyncWorkflow({
    outputRoot = process.cwd(),
    rulesyncWorkflow,
    global = false,
  }: ToolWorkflowFromRulesyncWorkflowParams): ClaudecodeWorkflow {
    return new this({
      outputRoot,
      relativeDirPath: this.getSettablePaths({ global }).relativeDirPath,
      relativeFilePath: replaceWorkflowFileExtension({
        fileName: rulesyncWorkflow.getRelativeFilePath(),
        from: WORKFLOW_FILE_EXTENSION,
        to: this.getFileExtension(),
      }),
      fileContent: rulesyncWorkflow.getFileContent(),
      global,
    });
  }

  static async fromFile({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
    global = false,
  }: ToolWorkflowFromFileParams): Promise<ClaudecodeWorkflow> {
    const dirPath = relativeDirPath ?? this.getSettablePaths({ global }).relativeDirPath;
    const fileContent = await readFileContent(join(outputRoot, dirPath, relativeFilePath));
    return new this({
      outputRoot,
      relativeDirPath: dirPath,
      relativeFilePath,
      fileContent,
      global,
    });
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
    global = false,
  }: ToolWorkflowForDeletionParams): ClaudecodeWorkflow {
    return new this({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      fileContent: "",
      global,
    });
  }
}
