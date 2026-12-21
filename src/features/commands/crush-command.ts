import {
  CRUSH_COMMANDS_GLOBAL_DIR,
  CRUSH_COMMANDS_PROJECT_DIR,
} from "../../constants/crush-paths.js";
import {
  PlainMarkdownCommand,
  type PlainMarkdownCommandImportNotice,
} from "./plain-markdown-command.js";
import { RulesyncCommand } from "./rulesync-command.js";
import { ToolCommandSettablePaths } from "./tool-command.js";

/**
 * Custom command for Crush.
 *
 * Crush walks its command directories recursively and lists every `*.md` file
 * in the command palette: `.crush/commands/` (project, `<data_directory>/commands`,
 * listed as `project:<id>`) and `~/.config/crush/commands/` (global, listed as
 * `user:<id>`). The id is the path below the directory without the extension,
 * its segments joined with `:`, so `git/commit.md` becomes `project:git:commit`.
 *
 * Crush reads no frontmatter: the whole file is sent as the prompt, and every
 * `$UPPER_CASE` token in it becomes a required argument that Crush asks for
 * and substitutes. rulesync therefore writes the bare body. On import a
 * hand-written frontmatter block (which Crush would send as prompt text) is
 * dropped with a warning and only the body is kept, as the Command Code target
 * does; a block that is not valid YAML stays in the body (see
 * {@link PlainMarkdownCommand}). The universal `$ARGUMENTS` placeholder
 * already has Crush's shape, so the body is not rewritten.
 *
 * @see https://github.com/charmbracelet/crush/blob/v1.0.0/internal/commands/commands.go
 */
export class CrushCommand extends PlainMarkdownCommand {
  static readonly importNotice: PlainMarkdownCommandImportNotice = {
    label: "Crush commands",
    keptReason: "Crush reads no frontmatter and sends the whole file as the prompt.",
    droppedReason:
      "Crush reads no frontmatter and sends it as part of the prompt, so only the body is kept.",
  };

  static getSettablePaths({ global = false }: { global?: boolean } = {}): ToolCommandSettablePaths {
    return {
      relativeDirPath: global ? CRUSH_COMMANDS_GLOBAL_DIR : CRUSH_COMMANDS_PROJECT_DIR,
    };
  }

  static isTargetedByRulesyncCommand(rulesyncCommand: RulesyncCommand): boolean {
    return this.isTargetedByRulesyncCommandDefault({
      rulesyncCommand,
      toolTarget: "crush",
    });
  }
}
