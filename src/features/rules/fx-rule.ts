import { FX_DIR, FX_RULE_FILE_NAME } from "../../constants/fx-paths.js";
import { SingleRootFileRule } from "./single-root-file-rule.js";
import { ToolRuleRootOnlySettablePaths } from "./tool-rule.js";

/**
 * Rule generator for fx, global scope only.
 *
 * fx reads the user instructions file `~/.fx/AGENTS.md` in every workspace.
 * In a project it reads the shared `AGENTS.md` files (the root one and nested
 * ones), which the agentsmd target already writes, so the RulesProcessor keeps
 * this target out of project mode (`supportsProject: false`). There is no
 * user rules directory, so non-root rules fold into the single file.
 *
 * @see https://fx.sh/docs/configure-fx/project-instructions.md
 */
export class FxRule extends SingleRootFileRule {
  static getSettablePaths(_options: { global?: boolean } = {}): ToolRuleRootOnlySettablePaths {
    return { root: { relativeDirPath: FX_DIR, relativeFilePath: FX_RULE_FILE_NAME } };
  }

  protected static override readonly toolTarget = "fx";
}
