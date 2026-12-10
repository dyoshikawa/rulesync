import { MAKI_RULE_FILE_NAME, makiGlobalConfigDir } from "../../constants/maki-paths.js";
import { SingleRootFileRule } from "./single-root-file-rule.js";
import { ToolRuleRootOnlySettablePaths } from "./tool-rule.js";

/**
 * Rule generator for Maki.
 *
 * In a project, Maki walks from the Git root down to the working directory and
 * loads one instruction file per directory, the first of `AGENTS.md`,
 * `CLAUDE.md`, `.github/copilot-instructions.md`, ... that exists. rulesync
 * emits the project-root `AGENTS.md` (the same shared root file the agentsmd
 * and codexcli targets write). The user instruction file is
 * `~/.config/maki/AGENTS.md` (`%APPDATA%\maki\AGENTS.md` on Windows).
 *
 * Maki has no rules directory, so non-root rules are folded into the same
 * file by the RulesProcessor.
 *
 * @see https://maki.sh/docs/context/
 */
export class MakiRule extends SingleRootFileRule {
  static getSettablePaths({
    global = false,
  }: { global?: boolean } = {}): ToolRuleRootOnlySettablePaths {
    return {
      root: {
        relativeDirPath: global ? makiGlobalConfigDir() : ".",
        relativeFilePath: MAKI_RULE_FILE_NAME,
      },
    };
  }

  protected static override readonly toolTarget = "maki";
}
