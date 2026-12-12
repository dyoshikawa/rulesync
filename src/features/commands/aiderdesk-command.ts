import { z } from "zod/mini";

import { AIDERDESK_COMMANDS_DIR_PATH } from "../../constants/aiderdesk-paths.js";
import type { ToolTarget } from "../../types/tool-targets.js";
import { FrontmatterMarkdownToolCommand } from "./frontmatter-markdown-command.js";
import { RulesyncCommand } from "./rulesync-command.js";
import type {
  ToolCommandFromRulesyncCommandParams,
  ToolCommandSettablePaths,
} from "./tool-command.js";

/**
 * AiderDesk custom commands are Markdown files with YAML frontmatter under
 * `.aider-desk/commands/` (project) and `~/.aider-desk/commands/` (user), read
 * recursively. Besides `description`, the frontmatter accepts `arguments`
 * (`description`, `required`), `includeContext`, `skills` (comma-separated),
 * `autoApprove` and `autonomyMode`; they round-trip through the `aiderdesk:`
 * section of the rulesync command.
 *
 * @see https://github.com/magiksoft/aider-desk/blob/main/docs-site/docs/core/commands.md
 * @see https://github.com/magiksoft/aider-desk/blob/main/src/main/custom-commands/custom-command-manager.ts
 */
// looseObject preserves unknown keys during parsing (like passthrough in Zod 3)
export const AiderdeskCommandFrontmatterSchema = z.looseObject({
  description: z.optional(z.string()),
});

export type AiderdeskCommandFrontmatter = z.infer<typeof AiderdeskCommandFrontmatterSchema>;

// A line that is only a universal inline shell expansion, `` !`cmd` ``.
const UNIVERSAL_SHELL_LINE = /^!`([^`\n]+)`[ \t]*$/gm;
// A line AiderDesk runs as a shell command: it starts with `!`. Only lines
// without a backtick are rewritten, so the universal form is never matched.
const AIDERDESK_SHELL_LINE = /^!([^`\n]+?)[ \t]*$/gm;

/**
 * Translate rulesync's universal command syntax into AiderDesk's:
 * - `$ARGUMENTS` → `{{ARGUMENTS}}` (all arguments joined by spaces).
 * - A line holding only `` !`cmd` `` → `!cmd`: AiderDesk runs every line that
 *   starts with `!` and replaces it with the output. An inline `` !`cmd` ``
 *   inside other text has no AiderDesk counterpart and stays literal.
 */
export function translateRulesyncBodyToAiderdesk(body: string): string {
  return body.replace(UNIVERSAL_SHELL_LINE, "!$1").replace(/\$ARGUMENTS\b/g, "{{ARGUMENTS}}");
}

/** Inverse of {@link translateRulesyncBodyToAiderdesk}, used on import. */
export function translateAiderdeskBodyToRulesync(body: string): string {
  return body.replace(/\{\{ARGUMENTS\}\}/g, "$ARGUMENTS").replace(AIDERDESK_SHELL_LINE, "!`$1`");
}

export class AiderdeskCommand extends FrontmatterMarkdownToolCommand<AiderdeskCommandFrontmatter> {
  static getSettablePaths(_options: { global?: boolean } = {}): ToolCommandSettablePaths {
    // The same relative path under the project root and the home directory.
    return { relativeDirPath: AIDERDESK_COMMANDS_DIR_PATH };
  }

  protected static override getToolTarget(): ToolTarget {
    return "aiderdesk";
  }

  protected static override getFrontmatterSchema() {
    return AiderdeskCommandFrontmatterSchema;
  }

  static override fromRulesyncCommand({
    outputRoot = process.cwd(),
    rulesyncCommand,
    validate = true,
    global = false,
  }: ToolCommandFromRulesyncCommandParams): AiderdeskCommand {
    return new AiderdeskCommand({
      outputRoot,
      frontmatter: this.toToolFrontmatter(rulesyncCommand.getFrontmatter()),
      body: translateRulesyncBodyToAiderdesk(rulesyncCommand.getBody()),
      relativeDirPath: this.getSettablePaths({ global }).relativeDirPath,
      relativeFilePath: rulesyncCommand.getRelativeFilePath(),
      validate,
    });
  }

  override toRulesyncCommand(): RulesyncCommand {
    return new RulesyncCommand({
      outputRoot: this.getRulesyncOutputRoot(),
      frontmatter: this.toRulesyncFrontmatter(),
      body: translateAiderdeskBodyToRulesync(this.body),
      relativeDirPath: RulesyncCommand.getSettablePaths().relativeDirPath,
      relativeFilePath: this.toRulesyncRelativeFilePath(),
      validate: true,
    });
  }
}
