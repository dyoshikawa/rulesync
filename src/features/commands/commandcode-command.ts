import { COMMANDCODE_COMMANDS_DIR_PATH } from "../../constants/commandcode-paths.js";
import {
  PlainMarkdownCommand,
  type PlainMarkdownCommandImportNotice,
} from "./plain-markdown-command.js";
import { RulesyncCommand } from "./rulesync-command.js";
import { ToolCommandSettablePaths } from "./tool-command.js";

/**
 * Custom slash command for Command Code.
 *
 * Command Code reads Markdown files from `.commandcode/commands/` (project)
 * and `~/.commandcode/commands/` (user), naming each command after the file's
 * basename; subdirectories only group the files. The file's full trimmed
 * body is the prompt that runs — YAML frontmatter is not stripped, only
 * skipped when the slash menu picks a summary line — so rulesync writes the
 * bare body. On import a hand-written file's frontmatter block is dropped
 * with a warning (Command Code would send it as prompt text; a rulesync
 * command carries its own frontmatter) and only the body is kept; a block
 * that is not valid YAML stays in the body (see {@link PlainMarkdownCommand}).
 *
 * @see https://commandcode.ai/docs/reference/slash-commands#custom-slash-commands
 */
export class CommandcodeCommand extends PlainMarkdownCommand {
  static readonly importNotice: PlainMarkdownCommandImportNotice = {
    label: "Command Code commands",
    keptReason: "Command Code does not strip frontmatter and sends the whole file as the prompt.",
    droppedReason:
      "Command Code does not strip frontmatter and sends it as part of the prompt, so only the body is kept.",
  };

  // Both scopes share the same relative path; the home-directory root is
  // applied by the generate pipeline in global mode.
  static getSettablePaths(_options: { global?: boolean } = {}): ToolCommandSettablePaths {
    return {
      relativeDirPath: COMMANDCODE_COMMANDS_DIR_PATH,
    };
  }

  static isTargetedByRulesyncCommand(rulesyncCommand: RulesyncCommand): boolean {
    return this.isTargetedByRulesyncCommandDefault({
      rulesyncCommand,
      toolTarget: "commandcode",
    });
  }
}
