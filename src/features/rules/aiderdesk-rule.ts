import { join } from "node:path";

import { AIDERDESK_RULES_DIR_PATH } from "../../constants/aiderdesk-paths.js";
import { RULESYNC_RULES_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { ValidationResult } from "../../types/ai-file.js";
import { readFileContent, toPosixPath } from "../../utils/file.js";
import { RulesyncRule } from "./rulesync-rule.js";
import {
  ToolRule,
  ToolRuleForDeletionParams,
  ToolRuleFromFileParams,
  ToolRuleFromRulesyncRuleParams,
  ToolRuleSettablePaths,
} from "./tool-rule.js";

export type AiderdeskRuleSettablePaths = Omit<ToolRuleSettablePaths, "root"> & {
  nonRoot: {
    relativeDirPath: string;
  };
};

/** Whether a rule path points into a subdirectory, which AiderDesk does not read. */
function isNested(relativeFilePath: string): boolean {
  return toPosixPath(relativeFilePath).includes("/");
}

/**
 * Rule generator for **AiderDesk**: each non-root rule becomes a plain
 * Markdown file `.aider-desk/rules/<name>.md`. AiderDesk adds every top-level
 * `*.md` there to the agent's context as is (there is no frontmatter and no
 * conditional loading), so every rule is always loaded.
 *
 * The root rule is not written: AiderDesk also adds the project-root
 * `AGENTS.md` to the context, which the `agentsmd` target writes (the
 * factory's `skipsRootRule`), so writing it here too would load it twice.
 *
 * @see https://github.com/magiksoft/aider-desk/blob/main/docs-site/docs/configuration/project-specific-rules.md
 * @see https://github.com/magiksoft/aider-desk/blob/main/src/main/task/task.ts
 */
export class AiderdeskRule extends ToolRule {
  static getSettablePaths(_options: { global?: boolean } = {}): AiderdeskRuleSettablePaths {
    return {
      nonRoot: {
        relativeDirPath: AIDERDESK_RULES_DIR_PATH,
      },
    };
  }

  static fromRulesyncRule({
    outputRoot = process.cwd(),
    rulesyncRule,
    validate = true,
  }: ToolRuleFromRulesyncRuleParams): AiderdeskRule {
    return new AiderdeskRule({
      outputRoot,
      relativeDirPath: this.getSettablePaths().nonRoot.relativeDirPath,
      relativeFilePath: rulesyncRule.getRelativeFilePath(),
      fileContent: rulesyncRule.getBody(),
      validate,
      root: false,
    });
  }

  static async fromFile({
    outputRoot = process.cwd(),
    relativeFilePath,
    validate = true,
  }: ToolRuleFromFileParams): Promise<AiderdeskRule> {
    const relativeDirPath = this.getSettablePaths().nonRoot.relativeDirPath;
    const fileContent = await readFileContent(join(outputRoot, relativeDirPath, relativeFilePath));

    return new AiderdeskRule({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      fileContent: fileContent.trim(),
      validate,
      root: false,
    });
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
  }: ToolRuleForDeletionParams): AiderdeskRule {
    return new AiderdeskRule({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      fileContent: "",
      validate: false,
      root: false,
    });
  }

  /**
   * Leave out rules in a subdirectory: AiderDesk reads only the top level of
   * `.aider-desk/rules/`, so a nested file would never be loaded.
   */
  static alignRulesyncRules(rules: RulesyncRule[]): { rules: RulesyncRule[]; warnings: string[] } {
    const skipped = rules.filter(
      (rule) =>
        !rule.getFrontmatter().root &&
        this.isTargetedByRulesyncRule(rule) &&
        isNested(rule.getRelativeFilePath()),
    );
    return {
      rules: rules.filter((rule) => !skipped.includes(rule)),
      warnings: skipped.map(
        (rule) =>
          `Skipping the rule ${join(RULESYNC_RULES_RELATIVE_DIR_PATH, rule.getRelativeFilePath())} for ` +
          `AiderDesk: it reads only the top level of ${AIDERDESK_RULES_DIR_PATH}, so a rule in a ` +
          "subdirectory would never be loaded. Move the rule to the top level of .rulesync/rules/.",
      ),
    };
  }

  toRulesyncRule(): RulesyncRule {
    // AiderDesk always loads every rule file, which other tools express as a
    // rule that matches every file.
    return new RulesyncRule({
      outputRoot: process.cwd(),
      relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
      relativeFilePath: this.getRelativeFilePath(),
      frontmatter: {
        root: false,
        targets: ["*"],
        globs: ["**/*"],
      },
      body: this.getFileContent(),
    });
  }

  validate(): ValidationResult {
    return { success: true, error: null };
  }

  protected static override readonly toolTarget = "aiderdesk";
}
