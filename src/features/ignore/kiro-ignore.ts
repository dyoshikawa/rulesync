import {
  KIRO_GLOBAL_IGNORE_FILE_NAME,
  KIRO_IGNORE_FILE_NAME,
  KIRO_SETTINGS_DIR_PATH,
} from "../../constants/kiro-paths.js";
import { ToolTarget } from "../../types/tool-targets.js";
import { getKiroRelativeDirPath } from "../../utils/kiro.js";
import { PlainToolIgnore } from "./plain-tool-ignore.js";
import { ToolIgnoreSettablePaths, ToolIgnoreSettablePathsParams } from "./tool-ignore.js";

export class KiroIgnore extends PlainToolIgnore {
  static getSettablePaths({
    global = false,
  }: ToolIgnoreSettablePathsParams = {}): ToolIgnoreSettablePaths {
    return {
      // `KIRO_HOME` relocates the Kiro CLI's global directory (see
      // `getKiroRelativeDirPath`).
      relativeDirPath: global
        ? getKiroRelativeDirPath({
            toolTarget: this.getToolTarget(),
            global,
            relativeDirPath: KIRO_SETTINGS_DIR_PATH,
          })
        : ".",
      relativeFilePath: global ? KIRO_GLOBAL_IGNORE_FILE_NAME : KIRO_IGNORE_FILE_NAME,
    };
  }

  /** The target this class writes for; the `kiro-cli` subclass narrows it. */
  protected static getToolTarget(): ToolTarget {
    return "kiro";
  }
}
