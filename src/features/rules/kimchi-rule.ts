import { KIMCHI_RULE_FILE_NAME } from "../../constants/kimchi-paths.js";
import { getKimchiRelativeDirPath, getKimchiRulesyncOutputRoot } from "../../utils/kimchi.js";
import { RulesyncRule } from "./rulesync-rule.js";
import { SingleRootFileRule } from "./single-root-file-rule.js";
import { ToolRuleRootOnlySettablePaths } from "./tool-rule.js";

/**
 * Rule generator for Kimchi.
 *
 * Kimchi loads one context file per directory, from the working directory up to
 * the filesystem root (`AGENTS.md`, or `CLAUDE.md` where there is none), plus
 * the user file `~/.config/kimchi/harness/AGENTS.md`. rulesync writes the shared
 * project-root `AGENTS.md` and the user file. Kimchi also reads
 * `.agents/rules/`, but that folder belongs to the Antigravity targets, whose
 * frontmatter differs, so non-root rules are folded into the root file by the
 * RulesProcessor.
 *
 * @see https://github.com/getkimchi/kimchi/blob/v1.70.1/README.md#context-files
 * @see https://github.com/getkimchi/kimchi/blob/v1.70.1/docs/agents-rules.md
 */
export class KimchiRule extends SingleRootFileRule {
  static getSettablePaths({
    global = false,
  }: { global?: boolean } = {}): ToolRuleRootOnlySettablePaths {
    return {
      root: {
        relativeDirPath: global ? getKimchiRelativeDirPath({ global }) : ".",
        relativeFilePath: KIMCHI_RULE_FILE_NAME,
      },
    };
  }

  /** The imported rule stays under the rulesync home when the agent directory is moved. */
  override toRulesyncRule(): RulesyncRule {
    return this.toRulesyncRuleDefault().withOutputRoot(
      getKimchiRulesyncOutputRoot({ nativeOutputRoot: this.outputRoot, global: this.global }),
    );
  }

  protected static override readonly toolTarget = "kimchi";
}
