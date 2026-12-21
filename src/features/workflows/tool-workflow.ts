import { RULESYNC_WORKFLOWS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import type { AiFileFromFileParams, ValidationResult } from "../../types/ai-file.js";
import { ToolFile } from "../../types/tool-file.js";
import { RulesyncWorkflow, WORKFLOW_FILE_EXTENSION } from "./rulesync-workflow.js";

export type ToolWorkflowSettablePaths = {
  relativeDirPath: string;
};

export type ToolWorkflowFromFileParams = AiFileFromFileParams & {
  global?: boolean;
};

export type ToolWorkflowForDeletionParams = {
  outputRoot?: string;
  relativeDirPath: string;
  relativeFilePath: string;
  global?: boolean;
};

export type ToolWorkflowFromRulesyncWorkflowParams = {
  outputRoot?: string;
  rulesyncWorkflow: RulesyncWorkflow;
  global?: boolean;
};

/**
 * Swap the workflow file extension `from` for `to` (`audit.js` to
 * `audit.dwf.ts`). A name that does not end with `from` is returned as is.
 */
export function replaceWorkflowFileExtension({
  fileName,
  from,
  to,
}: {
  fileName: string;
  from: string;
  to: string;
}): string {
  if (from === to || !fileName.endsWith(from)) return fileName;
  return `${fileName.slice(0, -from.length)}${to}`;
}

/**
 * A workflow script as a tool reads it. The content is the rulesync source
 * verbatim in both directions; subclasses choose the directory and, when the
 * tool uses another one, the file extension.
 */
export abstract class ToolWorkflow extends ToolFile {
  static getSettablePaths(_options: { global?: boolean } = {}): ToolWorkflowSettablePaths {
    throw new Error("Please implement this method in the subclass.");
  }

  /** File extension of the tool's workflow scripts. */
  static getFileExtension(): string {
    return WORKFLOW_FILE_EXTENSION;
  }

  /**
   * Why the tool cannot load this workflow, or `undefined` when it can. A
   * workflow with a reason is skipped with a warning instead of being written.
   */
  static getUnsupportedReason(_rulesyncWorkflow: RulesyncWorkflow): string | undefined {
    return undefined;
  }

  validate(): ValidationResult {
    return { success: true, error: null };
  }

  /**
   * The rulesync script this tool file holds. The script itself by default; a
   * subclass whose tool wraps the script (ZCode's metadata block) unwraps it.
   */
  protected toRulesyncFileContent(): string {
    return this.fileContent;
  }

  /**
   * What importing this file loses, or `undefined` when nothing is lost. The
   * processor reports it as a warning.
   */
  getImportLossWarning(): string | undefined {
    return undefined;
  }

  toRulesyncWorkflow(): RulesyncWorkflow {
    const toolClass = this.constructor as typeof ToolWorkflow;
    return new RulesyncWorkflow({
      outputRoot: this.outputRoot,
      relativeDirPath: RULESYNC_WORKFLOWS_RELATIVE_DIR_PATH,
      relativeFilePath: replaceWorkflowFileExtension({
        fileName: this.relativeFilePath,
        from: toolClass.getFileExtension(),
        to: WORKFLOW_FILE_EXTENSION,
      }),
      fileContent: this.toRulesyncFileContent(),
    });
  }
}
