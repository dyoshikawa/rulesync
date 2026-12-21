import {
  RULESYNC_MODELS_FILE_NAME,
  RULESYNC_RELATIVE_DIR_PATH,
} from "../../constants/rulesync-paths.js";
import type { AiFileFromFileParams, AiFileParams } from "../../types/ai-file.js";
import { ToolFile } from "../../types/tool-file.js";
import type { Logger } from "../../utils/logger.js";
import { RulesyncModels, type RulesyncModelsFile } from "./rulesync-models.js";

export type ToolModelsParams = AiFileParams;

export type ToolModelsFromRulesyncModelsParams = Omit<
  AiFileParams,
  "fileContent" | "relativeFilePath" | "relativeDirPath"
> & {
  rulesyncModels: RulesyncModels;
  logger?: Logger;
};

export type ToolModelsFromFileParams = Pick<
  AiFileFromFileParams,
  "outputRoot" | "validate" | "global"
> & {
  logger?: Logger;
};

export type ToolModelsForDeletionParams = {
  outputRoot?: string;
  relativeDirPath: string;
  relativeFilePath: string;
  global?: boolean;
};

export type ToolModelsSettablePaths = {
  relativeDirPath: string;
  relativeFilePath: string;
};

export abstract class ToolModels extends ToolFile {
  static getSettablePaths(_options?: { global?: boolean }): ToolModelsSettablePaths {
    throw new Error("Please implement this method in the subclass.");
  }

  /**
   * Whether the tool file declares anything the models feature maps (a
   * provider or a default model). Import skips a file that does not, so an
   * unrelated tool config never produces an empty `.rulesync/models.jsonc`.
   */
  abstract hasModelsContent(): boolean;

  abstract toRulesyncModels(): RulesyncModels;

  protected toRulesyncModelsDefault({
    json,
    outputRoot = this.outputRoot,
  }: {
    json: RulesyncModelsFile;
    /** Where the imported source tree goes; defaults to the tool file's root. */
    outputRoot?: string;
  }): RulesyncModels {
    return new RulesyncModels({
      outputRoot,
      relativeDirPath: RULESYNC_RELATIVE_DIR_PATH,
      relativeFilePath: RULESYNC_MODELS_FILE_NAME,
      fileContent: JSON.stringify(json, null, 2),
      validate: true,
    });
  }

  static async fromFile(_params: ToolModelsFromFileParams): Promise<ToolModels> {
    throw new Error("Please implement this method in the subclass.");
  }

  static forDeletion(_params: ToolModelsForDeletionParams): ToolModels {
    throw new Error("Please implement this method in the subclass.");
  }

  /**
   * Extra files this tool's models config lives in beyond its own settable
   * path (e.g. Pi's default model in its settings file). None by default.
   */
  static getAuxiliaryFiles(_params: {
    outputRoot?: string;
    global?: boolean;
    rulesyncModels: RulesyncModels;
    logger?: Logger;
  }): ToolFile[] | Promise<ToolFile[]> {
    return [];
  }

  static fromRulesyncModels(
    _params: ToolModelsFromRulesyncModelsParams,
  ): ToolModels | Promise<ToolModels> {
    throw new Error("Please implement this method in the subclass.");
  }
}
