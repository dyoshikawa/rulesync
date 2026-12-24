import { basename } from "node:path";

import { FREEHAND_COMMANDS_DIR_NAME } from "../../constants/freehand-paths.js";
import type { ToolTarget } from "../../types/tool-targets.js";
import { getFreehandRelativeDirPath } from "../../utils/freehand.js";
import * as v from "../../utils/valibot.js";
import { FrontmatterMarkdownToolCommand } from "./frontmatter-markdown-command.js";
import type { RulesyncCommand } from "./rulesync-command.js";
import type { ToolCommandSettablePaths } from "./tool-command.js";

/**
 * Freehand's own commands are Markdown files directly under
 * `.freehand/commands/` (project, read only in a folder the person trusts) and
 * `~/.freehand/commands/` (user, or `$FREEHAND_HOME/commands/`). `/name words`
 * sends the file's text as a user message, with the words put in at
 * `$ARGUMENTS` (or after the text), the placeholder rulesync's universal
 * command syntax uses. The only frontmatter key Freehand reads is
 * `description`, shown in the `/` menu.
 *
 * @see https://github.com/microsoft/FreeHand/blob/v0.1.6/docs/usage.md#your-own-commands
 * @see https://github.com/microsoft/FreeHand/blob/v0.1.6/src/freehand/usercommands.py
 */
// looseObject preserves unknown keys during parsing
export const FreehandCommandFrontmatterSchema = v.looseObject({
  description: v.optional(v.string()),
});

export type FreehandCommandFrontmatter = v.InferOutput<typeof FreehandCommandFrontmatterSchema>;

/**
 * The command names Freehand loads: the file stem, lowercased, must match the
 * `NAME` pattern of Freehand's command loader. A file with any other name is
 * skipped without a word, so its command would never appear.
 * @see https://github.com/microsoft/FreeHand/blob/v0.1.6/src/freehand/usercommands.py
 */
const FREEHAND_COMMAND_NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/;

/**
 * Freehand's own slash commands (`ui.COMMANDS`) and the aliases it rewrites
 * before looking anything up (`ui.ALIASES`). A command file with one of these
 * names is left out of the list without a warning: the built-in keeps the name.
 * `init` and `review` are not here, since a file of that name replaces the
 * built-in prompt.
 * @see https://github.com/microsoft/FreeHand/blob/v0.1.6/src/freehand/ui.py
 */
const FREEHAND_BUILTIN_COMMAND_NAMES: ReadonlySet<string> = new Set([
  "diff",
  "undo",
  "copy",
  "fork",
  "context",
  "thinking",
  "export",
  "new",
  "resume",
  "rename",
  "status",
  "quit",
  "model",
  "effort",
  "usage",
  "login",
  "logout",
  "mcp",
  "skills",
  "theme",
  "vim",
  "mouse",
  "help",
  "exit",
  "clear",
  "branch",
]);

export class FreehandCommand extends FrontmatterMarkdownToolCommand<FreehandCommandFrontmatter> {
  static getSettablePaths({ global = false }: { global?: boolean } = {}): ToolCommandSettablePaths {
    return {
      relativeDirPath: getFreehandRelativeDirPath({
        global,
        relativeDirPath: FREEHAND_COMMANDS_DIR_NAME,
      }),
    };
  }

  protected static override getToolTarget(): ToolTarget {
    return "freehand";
  }

  protected static override getFrontmatterSchema() {
    return FreehandCommandFrontmatterSchema;
  }

  /**
   * Refuse to write a command Freehand would not load (see
   * {@link FREEHAND_COMMAND_NAME}). The processor calls this on the flattened
   * path, so the stem checked is the name the file would actually have.
   */
  static getWriteBlockReason({
    rulesyncCommand,
  }: {
    rulesyncCommand: RulesyncCommand;
    global: boolean;
  }): string | null {
    const stem = basename(rulesyncCommand.getRelativeFilePath(), ".md").toLowerCase();
    if (FREEHAND_BUILTIN_COMMAND_NAMES.has(stem)) {
      return (
        `/${stem} is one of Freehand's own commands, which keep their name: Freehand leaves a command file of that name out without a warning. ` +
        "Rename the command, or exclude it from this target with `targets`."
      );
    }
    if (FREEHAND_COMMAND_NAME.test(stem)) {
      return null;
    }
    return (
      "Freehand loads a command only when its file name is 1 to 40 lowercase letters, digits, " +
      "'-' or '_', starting with a letter or digit, and skips any other file without a warning. " +
      "Rename the command, or exclude it from this target with `targets`."
    );
  }
}
