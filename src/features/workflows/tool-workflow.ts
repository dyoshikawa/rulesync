import { RULESYNC_WORKFLOWS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import type { AiFileFromFileParams, ValidationResult } from "../../types/ai-file.js";
import { ToolFile } from "../../types/tool-file.js";
import { RulesyncWorkflow } from "./rulesync-workflow.js";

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
 * A workflow script as a tool reads it. The content is the rulesync source
 * verbatim in both directions; subclasses only choose the directory.
 */
export abstract class ToolWorkflow extends ToolFile {
  static getSettablePaths(_options: { global?: boolean } = {}): ToolWorkflowSettablePaths {
    throw new Error("Please implement this method in the subclass.");
  }

  validate(): ValidationResult {
    return { success: true, error: null };
  }

  toRulesyncWorkflow(): RulesyncWorkflow {
    return new RulesyncWorkflow({
      outputRoot: this.outputRoot,
      relativeDirPath: RULESYNC_WORKFLOWS_RELATIVE_DIR_PATH,
      relativeFilePath: this.relativeFilePath,
      fileContent: this.fileContent,
    });
  }
}
