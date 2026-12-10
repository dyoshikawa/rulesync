import { join } from "node:path";

import { KIRO_PROMPTS_DIR_PATH } from "../../constants/kiro-paths.js";
import { ValidationResult } from "../../types/ai-file.js";
import { ToolTarget } from "../../types/tool-targets.js";
import { readFileContent } from "../../utils/file.js";
import { parseFrontmatter } from "../../utils/frontmatter.js";
import { getKiroRelativeDirPath } from "../../utils/kiro.js";
import { RulesyncCommand, RulesyncCommandFrontmatter } from "./rulesync-command.js";
import {
  ToolCommand,
  ToolCommandForDeletionParams,
  ToolCommandFromFileParams,
  ToolCommandFromRulesyncCommandParams,
  ToolCommandSettablePaths,
} from "./tool-command.js";

export class KiroCommand extends ToolCommand {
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
  }: ToolCommandFromRulesyncCommandParams): KiroCommand {
    const paths = this.getSettablePaths({ global });

    return new KiroCommand({
      outputRoot: outputRoot,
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
      toolTarget: "kiro",
    });
  }

  static async fromFile({
    outputRoot = process.cwd(),
    relativeFilePath,
    validate = true,
    global = false,
  }: ToolCommandFromFileParams): Promise<KiroCommand> {
    const paths = this.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, relativeFilePath);

    const fileContent = await readFileContent(filePath);
    const { body: content } = parseFrontmatter(fileContent, filePath);

    return new KiroCommand({
      outputRoot: outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath,
      fileContent: content.trim(),
      validate,
    });
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
  }: ToolCommandForDeletionParams): KiroCommand {
    return new KiroCommand({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      fileContent: "",
      validate: false,
    });
  }
}
