import { join } from "node:path";

import { z } from "zod/mini";

import { AIDERDESK_COMMANDS_DIR_PATH } from "../../constants/aiderdesk-paths.js";
import type { ToolTarget } from "../../types/tool-targets.js";
import { quoteForLog } from "../../utils/control-characters.js";
import type { Logger } from "../../utils/logger.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";
import { FrontmatterMarkdownToolCommand } from "./frontmatter-markdown-command.js";
import { RulesyncCommand } from "./rulesync-command.js";
import type {
  ToolCommandFromRulesyncCommandParams,
  ToolCommandSettablePaths,
} from "./tool-command.js";

/**
 * AiderDesk custom commands are Markdown files with YAML frontmatter under
 * `.aider-desk/commands/` (project) and `~/.aider-desk/commands/` (user), read
 * recursively. Besides `description`, AiderDesk reads `arguments`
 * (`description`, `required`), `includeContext`, `skills` (comma-separated)
 * and `autonomyMode` (`manual` / `guided` / `autonomous`); every key
 * round-trips through the `aiderdesk:` section of the rulesync command. The
 * `autoApprove` key the docs show is not read by the command loader (use
 * `autonomyMode`), but it is passed through as written.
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
const UNIVERSAL_SHELL_LINE = /^!`([^`\n]+)`[ \t]*$/;
// A line AiderDesk runs as a shell command (it starts with `!`) that has a
// universal form: no backtick, and not a Markdown image (`![alt](src)`).
const AIDERDESK_SHELL_LINE = /^!(?!\[)([^`\n]+?)[ \t]*$/;

/** The body's lines, each with a trailing `\r` of a CRLF body set apart. */
function splitBodyLines(body: string): { text: string; crlf: boolean }[] {
  return body.split("\n").map((line) => {
    const crlf = line.endsWith("\r");
    return { text: crlf ? line.slice(0, -1) : line, crlf };
  });
}

function mapLines(body: string, map: (line: string) => string): string {
  return splitBodyLines(body)
    .map(({ text, crlf }) => {
      // Keep the `\r` out of the match and put it back afterwards.
      const mapped = map(text);
      return crlf ? `${mapped}\r` : mapped;
    })
    .join("\n");
}

/**
 * Translate rulesync's universal command syntax into AiderDesk's:
 * - `$ARGUMENTS` → `{{ARGUMENTS}}` (all arguments joined by spaces).
 * - A line holding only `` !`cmd` `` → `!cmd`: AiderDesk runs every line that
 *   starts with `!` and replaces it with the output.
 * - Any other line that starts with `!` (an inline `` !`cmd` `` followed by
 *   text, a Markdown image `![alt](src)`, ...) is escaped as `\!`, so
 *   AiderDesk keeps it as text instead of running it as a shell command. A
 *   Markdown backslash escape is used rather than a leading space because
 *   AiderDesk trims the whole template, which would strip a space from the
 *   first line.
 */
export function translateRulesyncBodyToAiderdesk(body: string): string {
  return mapLines(body, (line) => {
    const shell = UNIVERSAL_SHELL_LINE.exec(line);
    if (shell) return `!${shell[1]}`;
    return line.startsWith("!") ? `\\${line}` : line;
  }).replace(/\$ARGUMENTS\b/g, "{{ARGUMENTS}}");
}

/**
 * The lines AiderDesk runs as shell commands that import cannot carry as one:
 * a line that starts with `!` (not a Markdown image) and holds a backtick.
 * AiderDesk hands the rest of the line to the shell, where the backtick is a
 * command substitution, but the universal `` !`cmd` `` form cannot hold one.
 * Such a line is imported as written, and the next generate does not hand
 * AiderDesk the same command back:
 * - A line that is exactly `` !`cmd` `` reads as rulesync's `` !`cmd` ``
 *   expansion, which other targets run as `cmd` and generate writes back as
 *   `!cmd`. AiderDesk ran `` `cmd` ``: the output of `cmd`, as a command.
 * - Any other such line is text to rulesync, which generate escapes as `\!`.
 * @see https://github.com/magiksoft/aider-desk/blob/v0.96.0/src/main/custom-commands/custom-command-manager.ts
 */
function warnOnAiderdeskShellLinesWithBacktick({
  body,
  relativePath,
  logger,
}: {
  body: string;
  relativePath: string;
  logger?: Logger;
}): void {
  if (!logger) return;
  for (const { text: line } of splitBodyLines(body)) {
    if (!line.startsWith("!") || line.startsWith("![") || !line.includes("`")) continue;
    const prefix = `AiderDesk command ${quoteForLog(relativePath)}: AiderDesk runs the line ${quoteValueForWarning(line)} as a shell command`;
    const universal = UNIVERSAL_SHELL_LINE.exec(line);
    if (universal) {
      const command = universal[1] ?? "";
      logger.warn(
        `${prefix}, so it runs the output of ${quoteValueForWarning(command)} as a command, but Rulesync reads the line as its \`!\`cmd\`\` expansion of ${quoteValueForWarning(command)}: it is imported as written, other targets run ${quoteValueForWarning(command)} itself, and the next generate writes it back as ${quoteValueForWarning(`!${command}`)}, so AiderDesk will no longer run it as written.`,
      );
      continue;
    }
    logger.warn(
      `${prefix}, but Rulesync's \`!\`cmd\`\` syntax cannot hold its backtick, so the line is imported as written and read as text: the next generate escapes it as "\\!", and AiderDesk will no longer run it. Use $(...) instead of backticks to keep it a shell command.`,
    );
  }
}

/** Inverse of {@link translateRulesyncBodyToAiderdesk}, used on import. */
export function translateAiderdeskBodyToRulesync(body: string): string {
  return mapLines(body.replace(/\{\{ARGUMENTS\}\}/g, "$ARGUMENTS"), (line) => {
    // Undo the escape generation adds to a text line that starts with `!`.
    if (line.startsWith("\\!")) return line.slice(1);
    const shell = AIDERDESK_SHELL_LINE.exec(line);
    return shell ? `!\`${shell[1]}\`` : line;
  });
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

  override toRulesyncCommand({ logger }: { logger?: Logger } = {}): RulesyncCommand {
    warnOnAiderdeskShellLinesWithBacktick({
      body: this.body,
      relativePath: join(this.getRelativeDirPath(), this.getRelativeFilePath()),
      logger,
    });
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
