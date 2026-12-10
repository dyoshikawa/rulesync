import { WORKBUDDY_AI_DIR } from "../../constants/workbuddy-paths.js";
import type { ToolTarget } from "../../types/tool-targets.js";
import { WorkbuddyRule } from "./workbuddy-rule.js";

/**
 * Global instructions for WorkBuddy AI, the English desktop build.
 *
 * Same `CODEBUDDY.md` loader as {@link WorkbuddyRule}. The profile directory is
 * `~/.workbuddy-ai` (`dataFolderName` in that build's `product.json`).
 */
export class WorkbuddyAiRule extends WorkbuddyRule {
  protected static override globalDir = WORKBUDDY_AI_DIR;
  protected static override readonly toolTarget: ToolTarget = "workbuddy-ai";
}
