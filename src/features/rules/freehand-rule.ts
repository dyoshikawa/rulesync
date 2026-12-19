import { FREEHAND_RULE_FILE_NAME } from "../../constants/freehand-paths.js";
import { getFreehandRelativeDirPath, getFreehandRulesyncOutputRoot } from "../../utils/freehand.js";
import { RulesyncRule } from "./rulesync-rule.js";
import { SingleRootFileRule } from "./single-root-file-rule.js";
import { ToolRuleRootOnlySettablePaths } from "./tool-rule.js";

/**
 * Rule generator for Freehand, global scope only.
 *
 * Freehand gives the model the person's own `~/.freehand/AGENTS.md` (or
 * `$FREEHAND_HOME/AGENTS.md`) at the start of every session. In a project it
 * reads the shared `AGENTS.md` files from the repository root down to the
 * current directory, which the agentsmd target already writes, so the
 * RulesProcessor keeps this target out of project mode
 * (`supportsProject: false`). There is no user rules directory, so non-root
 * rules fold into the single file.
 *
 * @see https://github.com/microsoft/FreeHand/blob/v0.1.6/docs/usage.md#what-the-model-is-given
 */
export class FreehandRule extends SingleRootFileRule {
  static getSettablePaths({
    global = false,
  }: { global?: boolean } = {}): ToolRuleRootOnlySettablePaths {
    return {
      root: {
        relativeDirPath: getFreehandRelativeDirPath({ global }),
        relativeFilePath: FREEHAND_RULE_FILE_NAME,
      },
    };
  }

  /**
   * The imported overview goes to the `.rulesync/` beside the user file it was
   * read from (the home directory), or to the rulesync home when
   * `FREEHAND_HOME` redirects Freehand's own files, rather than to the working
   * directory.
   */
  override toRulesyncRule(): RulesyncRule {
    return this.toRulesyncRuleDefault().withOutputRoot(
      getFreehandRulesyncOutputRoot({ nativeOutputRoot: this.outputRoot, global: this.global }),
    );
  }

  protected static override readonly toolTarget = "freehand";
}
