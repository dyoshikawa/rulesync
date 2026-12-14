import { join } from "node:path";

import {
  CRUSH_COMMANDS_GLOBAL_DIR,
  CRUSH_COMMANDS_PROJECT_DIR,
} from "../../constants/crush-paths.js";
import { ValidationResult } from "../../types/ai-file.js";
import { quoteForLog } from "../../utils/control-characters.js";
import { readFileContent, toPosixPath } from "../../utils/file.js";
import { parseFrontmatter } from "../../utils/frontmatter.js";
import { warnOnceWithFallback } from "../../utils/logger.js";
import { RulesyncCommand, RulesyncCommandFrontmatter } from "./rulesync-command.js";
import {
  ToolCommand,
  ToolCommandForDeletionParams,
  ToolCommandFromFileParams,
  ToolCommandFromRulesyncCommandParams,
  ToolCommandSettablePaths,
} from "./tool-command.js";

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
 * {@link CrushCommand.importBody}). The universal `$ARGUMENTS` placeholder
 * already has Crush's shape, so the body is not rewritten.
 *
 * @see https://github.com/charmbracelet/crush/blob/v1.0.0/internal/commands/commands.go
 */
export class CrushCommand extends ToolCommand {
  static getSettablePaths({ global = false }: { global?: boolean } = {}): ToolCommandSettablePaths {
    return {
      relativeDirPath: global ? CRUSH_COMMANDS_GLOBAL_DIR : CRUSH_COMMANDS_PROJECT_DIR,
    };
  }

  toRulesyncCommand(): RulesyncCommand {
    const rulesyncFrontmatter: RulesyncCommandFrontmatter = {
      targets: ["*"],
    };

    return new RulesyncCommand({
      outputRoot: process.cwd(),
      frontmatter: rulesyncFrontmatter,
      body: this.getFileContent(),
      relativeDirPath: RulesyncCommand.getSettablePaths().relativeDirPath,
      relativeFilePath: this.relativeFilePath,
      validate: true,
    });
  }

  static fromRulesyncCommand({
    outputRoot = process.cwd(),
    rulesyncCommand,
    validate = true,
    global = false,
  }: ToolCommandFromRulesyncCommandParams): CrushCommand {
    const paths = this.getSettablePaths({ global });

    return new CrushCommand({
      outputRoot,
      fileContent: rulesyncCommand.getBody(),
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: rulesyncCommand.getRelativeFilePath(),
      validate,
    });
  }

  validate(): ValidationResult {
    return { success: true, error: null };
  }

  getBody(): string {
    return this.getFileContent();
  }

  static isTargetedByRulesyncCommand(rulesyncCommand: RulesyncCommand): boolean {
    return this.isTargetedByRulesyncCommandDefault({
      rulesyncCommand,
      toolTarget: "crush",
    });
  }

  static async fromFile({
    outputRoot = process.cwd(),
    relativeFilePath,
    validate = true,
    global = false,
  }: ToolCommandFromFileParams): Promise<CrushCommand> {
    const paths = this.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, relativeFilePath);

    const fileContent = await readFileContent(filePath);

    return new CrushCommand({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath,
      fileContent: this.importBody({
        fileContent,
        displayPath: toPosixPath(join(paths.relativeDirPath, relativeFilePath)),
      }),
      validate,
    });
  }

  /**
   * The body an imported command keeps. Crush parses no frontmatter, so a
   * leading `---` block is prompt text to Crush: a valid YAML block is dropped
   * with a warning (the rulesync command carries its own frontmatter), and a
   * block that is not valid YAML is kept as part of the body with a warning
   * instead of failing the whole import over a file Crush reads fine.
   */
  private static importBody({
    fileContent,
    displayPath,
  }: {
    fileContent: string;
    displayPath: string;
  }): string {
    let parsed: ReturnType<typeof parseFrontmatter>;
    try {
      parsed = parseFrontmatter(fileContent);
    } catch {
      warnOnceWithFallback(
        undefined,
        `Crush commands: the frontmatter block of ${quoteForLog(displayPath)} is not valid YAML, so it is imported as part of the command body. Crush reads no frontmatter and sends the whole file as the prompt.`,
      );
      return fileContent.trim();
    }

    const body = parsed.body.trim();
    if (parsed.hasFrontmatter && body !== fileContent.trim()) {
      warnOnceWithFallback(
        undefined,
        `Crush commands: dropping the frontmatter block of ${quoteForLog(displayPath)} on import. Crush reads no frontmatter and sends it as part of the prompt, so only the body is kept.`,
      );
    }
    return body;
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
  }: ToolCommandForDeletionParams): CrushCommand {
    return new CrushCommand({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      fileContent: "",
      validate: false,
    });
  }
}
