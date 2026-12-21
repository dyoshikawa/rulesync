import { TRAECN_USER_RULES_DIR_PATH } from "../../constants/trae-paths.js";
import type { ToolTarget } from "../../types/tool-targets.js";
import { TraeRule } from "./trae-rule.js";

/**
 * Rule generator for TRAE CN.
 *
 * Project rules stay in `.trae/rules/`, the same directory the international
 * build and the CN docs use. User rules move to `~/.trae-cn/user_rules/`,
 * which is `dataFolderName` (`.trae-cn`) plus the `user_rules` directory from
 * https://docs.trae.cn/ide_rules.
 */
export class TraecnRule extends TraeRule {
  protected static override globalUserRulesDirPath = TRAECN_USER_RULES_DIR_PATH;
  protected static override readonly toolTarget: ToolTarget = "traecn";
}
