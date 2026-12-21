import { KIRO_PROMPTS_DIR_PATH } from "../../constants/kiro-paths.js";
import { ToolTarget } from "../../types/tool-targets.js";
import { getKiroRelativeDirPath } from "../../utils/kiro.js";
import {
  PlainMarkdownCommand,
  type PlainMarkdownCommandImportNotice,
} from "./plain-markdown-command.js";
import { RulesyncCommand } from "./rulesync-command.js";
import { ToolCommandSettablePaths } from "./tool-command.js";

/**
 * Prompt file for Kiro.
 *
 * Kiro's prompt files are file templates whose content is the prompt: its docs
 * describe no frontmatter for them (unlike steering files, skills and Markdown
 * agents), and the open-source Amazon Q Developer CLI that Kiro CLI grew out
 * of reads the whole `<name>.md` file as the prompt. rulesync therefore writes
 * the bare body. On import a hand-written frontmatter block is dropped with a
 * warning and only the body is kept; a block that is not valid YAML stays in
 * the body (see {@link PlainMarkdownCommand}).
 *
 * @see https://kiro.dev/docs/cli/chat/manage-prompts/
 * @see https://github.com/aws/amazon-q-developer-cli/blob/main/crates/chat-cli/src/cli/chat/cli/prompts.rs
 */
export class KiroCommand extends PlainMarkdownCommand {
  static readonly importNotice: PlainMarkdownCommandImportNotice = {
    label: "Kiro prompts",
    keptReason: "Kiro documents no frontmatter for prompt files: the file content is the prompt.",
    droppedReason:
      "Kiro documents no frontmatter for prompt files and would send it as part of the prompt, so only the body is kept.",
  };

  // Kiro reads prompts from `.kiro/prompts/` (workspace) and, for the Kiro
  // CLI, also from `~/.kiro/prompts/` (global, local takes precedence). Both
  // scopes share the same relative path; the home-directory root is applied
  // by the generate pipeline in global mode, and `KIRO_HOME` relocates the
  // Kiro CLI's global directory (see `getKiroRelativeDirPath`).
  // https://kiro.dev/docs/cli/chat/manage-prompts/
  static getSettablePaths(options: { global?: boolean } = {}): ToolCommandSettablePaths {
    return {
      relativeDirPath: getKiroRelativeDirPath({
        toolTarget: this.getToolTarget(),
        global: options.global,
        relativeDirPath: KIRO_PROMPTS_DIR_PATH,
      }),
    };
  }

  /** The target this class writes for; the subclasses narrow it. */
  protected static getToolTarget(): ToolTarget {
    return "kiro";
  }

  static isTargetedByRulesyncCommand(rulesyncCommand: RulesyncCommand): boolean {
    return this.isTargetedByRulesyncCommandDefault({
      rulesyncCommand,
      toolTarget: "kiro",
    });
  }
}
