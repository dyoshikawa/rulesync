import { join } from "node:path";

import {
  AIDERDESK_GLOBAL_ROOT_RULE_FILE_NAME,
  AIDERDESK_RULES_DIR_PATH,
} from "../../constants/aiderdesk-paths.js";
import {
  RULESYNC_OVERVIEW_FILE_NAME,
  RULESYNC_RULES_RELATIVE_DIR_PATH,
} from "../../constants/rulesync-paths.js";
import { ValidationResult } from "../../types/ai-file.js";
import { readFileContent, toPosixPath } from "../../utils/file.js";
import { RulesyncRule } from "./rulesync-rule.js";
import {
  ToolRule,
  ToolRuleForDeletionParams,
  ToolRuleFromFileParams,
  ToolRuleFromRulesyncRuleParams,
  ToolRuleSettablePaths,
  ToolRuleSettablePathsGlobal,
} from "./tool-rule.js";

export type AiderdeskRuleSettablePaths = Omit<ToolRuleSettablePaths, "root"> & {
  nonRoot: {
    relativeDirPath: string;
  };
};

export type AiderdeskRuleSettablePathsGlobal = ToolRuleSettablePathsGlobal & {
  nonRoot: {
    relativeDirPath: string;
  };
};

/** Whether a rule path points into a subdirectory, which AiderDesk does not read. */
function isNested(relativeFilePath: string): boolean {
  return toPosixPath(relativeFilePath).includes("/");
}

/**
 * Rule generator for **AiderDesk**: each rule becomes a plain Markdown file in
 * `.aider-desk/rules/` (project) or `~/.aider-desk/rules/` (global). AiderDesk
 * adds every top-level `*.md` there to the agent's context as is (there is no
 * frontmatter and no conditional loading), so every rule is always loaded.
 *
 * In a project the root rule is not written: AiderDesk also adds the
 * project-root `AGENTS.md` to the context, which the `agentsmd` target writes
 * (the factory's `skipsRootRule`), so writing it here too would load it twice.
 * AiderDesk reads no global `AGENTS.md`, so in global mode the root rule is
 * written beside the other rules as `~/.aider-desk/rules/AGENTS.md`.
 *
 * @see https://github.com/magiksoft/aider-desk/blob/main/docs-site/docs/configuration/project-specific-rules.md
 * @see https://github.com/magiksoft/aider-desk/blob/main/src/main/task/task.ts
 */
export class AiderdeskRule extends ToolRule {
  static getSettablePaths({ global = false }: { global?: boolean } = {}):
    | AiderdeskRuleSettablePaths
    | AiderdeskRuleSettablePathsGlobal {
    const nonRoot = { relativeDirPath: AIDERDESK_RULES_DIR_PATH };
    if (global) {
      return {
        root: {
          relativeDirPath: AIDERDESK_RULES_DIR_PATH,
          relativeFilePath: AIDERDESK_GLOBAL_ROOT_RULE_FILE_NAME,
        },
        nonRoot,
      };
    }
    return { nonRoot };
  }

  static fromRulesyncRule({
    outputRoot = process.cwd(),
    rulesyncRule,
    validate = true,
    global = false,
  }: ToolRuleFromRulesyncRuleParams): AiderdeskRule {
    const root = global && (rulesyncRule.getFrontmatter().root ?? false);
    return new AiderdeskRule({
      outputRoot,
      relativeDirPath: AIDERDESK_RULES_DIR_PATH,
      relativeFilePath: root
        ? AIDERDESK_GLOBAL_ROOT_RULE_FILE_NAME
        : rulesyncRule.getRelativeFilePath(),
      fileContent: rulesyncRule.getBody(),
      validate,
      root,
    });
  }

  static async fromFile({
    outputRoot = process.cwd(),
    relativeFilePath,
    validate = true,
    global = false,
  }: ToolRuleFromFileParams): Promise<AiderdeskRule> {
    const fileContent = await readFileContent(
      join(outputRoot, AIDERDESK_RULES_DIR_PATH, relativeFilePath),
    );

    return new AiderdeskRule({
      outputRoot,
      relativeDirPath: AIDERDESK_RULES_DIR_PATH,
      relativeFilePath,
      fileContent: fileContent.trim(),
      validate,
      root: global && relativeFilePath === AIDERDESK_GLOBAL_ROOT_RULE_FILE_NAME,
    });
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
    global = false,
  }: ToolRuleForDeletionParams): AiderdeskRule {
    return new AiderdeskRule({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      fileContent: "",
      validate: false,
      root: global && relativeFilePath === AIDERDESK_GLOBAL_ROOT_RULE_FILE_NAME,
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
      relativeFilePath: this.isRoot() ? RULESYNC_OVERVIEW_FILE_NAME : this.getRelativeFilePath(),
      frontmatter: {
        root: this.isRoot(),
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
