import { WORKBUDDY_DIR, WORKBUDDY_RULE_FILE_NAME } from "../../constants/workbuddy-paths.js";
import type { ToolTarget } from "../../types/tool-targets.js";
import { SingleRootFileRule } from "./single-root-file-rule.js";
import { ToolRuleRootOnlySettablePaths } from "./tool-rule.js";

/**
 * Global instructions for WorkBuddy, Tencent's Chinese desktop agent.
 *
 * The user-level loader reads `~/.workbuddy/CODEBUDDY.md`. It does not read
 * `~/.workbuddy/AGENTS.md`. Project instructions are a separate loader: it
 * tries `CODEBUDDY.md` and then `AGENTS.md` in the project. The project
 * `CODEBUDDY.md` is the `codebuddy` target, so this target only writes the
 * profile file (`supportsProject: false`).
 */
export class WorkbuddyRule extends SingleRootFileRule {
  protected static globalDir = WORKBUDDY_DIR;

  static getSettablePaths(_options: { global?: boolean } = {}): ToolRuleRootOnlySettablePaths {
    return {
      root: {
        // Project mode is disabled. The path is always the profile file, so a
        // project generate cannot overwrite the `codebuddy` target's
        // `CODEBUDDY.md`.
        relativeDirPath: this.globalDir,
        relativeFilePath: WORKBUDDY_RULE_FILE_NAME,
      },
    };
  }

  protected static override isRootFilePath({
    relativeDirPath,
    relativeFilePath,
  }: {
    relativeDirPath: string;
    relativeFilePath: string;
    global: boolean;
  }): boolean {
    return relativeFilePath === WORKBUDDY_RULE_FILE_NAME && relativeDirPath === this.globalDir;
  }

  protected static override readonly toolTarget: ToolTarget = "workbuddy";
}
