import { join } from "node:path";

import {
  CLAUDECODE_DIR,
  CLAUDECODE_MEMORIES_DIR_NAME,
  CLAUDECODE_RULE_FILE_NAME,
} from "../../constants/claudecode-paths.js";
import { ValidationResult } from "../../types/ai-file.js";
import { getClaudecodeRelativeDirPath } from "../../utils/claudecode-config-dir.js";
import { readFileContent } from "../../utils/file.js";
import { RulesyncRule } from "./rulesync-rule.js";
import {
  ToolRule,
  ToolRuleBuildLocalRootFileParams,
  ToolRuleForDeletionParams,
  ToolRuleFromFileParams,
  ToolRuleFromRulesyncRuleParams,
  ToolRuleSettablePaths,
  ToolRuleSettablePathsGlobal,
} from "./tool-rule.js";

export type ClaudecodeLegacyRuleSettablePaths = Omit<ToolRuleSettablePaths, "root"> & {
  root: {
    relativeDirPath: string;
    relativeFilePath: string;
  };
  alternativeRoots?: Array<{
    relativeDirPath: string;
    relativeFilePath: string;
  }>;
  nonRoot: {
    relativeDirPath: string;
  };
};

export type ClaudecodeLegacyRuleSettablePathsGlobal = ToolRuleSettablePathsGlobal;

/**
 * Legacy rule generator for Claude Code AI assistant
 *
 * Generates CLAUDE.md memory files based on rulesync rule content.
 * Supports the Claude Code memory system with import references.
 *
 * Legacy format:
 * - {project}/CLAUDE.md (root: true)
 * - {project}/.claude/memories/*.md (root: false)
 * - {project}/CLAUDE.md references to {project}/.claude/memories/*.md using `@` syntax
 */
export class ClaudecodeLegacyRule extends ToolRule {
  /**
   * Build this tool's separate personal local-root file (`localRootMode:
   * "separate-local-file"`), for generation and import. See
   * {@link ToolRuleBuildLocalRootFileParams}.
   */
  static buildLocalRootFile({
    outputRoot,
    global,
    fileName,
    body,
    relativeDirPath,
    localRoot,
  }: ToolRuleBuildLocalRootFileParams): ToolRule {
    const paths = ClaudecodeLegacyRule.getSettablePaths({ global });
    return new ClaudecodeLegacyRule({
      outputRoot,
      relativeDirPath: relativeDirPath ?? paths.root.relativeDirPath,
      relativeFilePath: fileName,
      fileContent: body,
      validate: true,
      root: true,
      localRoot,
    });
  }

  static getSettablePaths({
    global,
  }: {
    global?: boolean;
  } = {}): ClaudecodeLegacyRuleSettablePaths | ClaudecodeLegacyRuleSettablePathsGlobal {
    if (global) {
      return {
        root: {
          // `CLAUDE_CONFIG_DIR` relocates `~/.claude` (see
          // `getClaudecodeRelativeDirPath`).
          relativeDirPath: getClaudecodeRelativeDirPath({
            global,
            relativeDirPath: join(CLAUDECODE_DIR, "."),
          }),
          relativeFilePath: CLAUDECODE_RULE_FILE_NAME,
        },
      };
    }
    return {
      root: {
        relativeDirPath: ".",
        relativeFilePath: CLAUDECODE_RULE_FILE_NAME,
      },
      alternativeRoots: [
        {
          relativeDirPath: CLAUDECODE_DIR,
          relativeFilePath: CLAUDECODE_RULE_FILE_NAME,
        },
      ],
      nonRoot: {
        relativeDirPath: join(CLAUDECODE_DIR, CLAUDECODE_MEMORIES_DIR_NAME),
      },
    };
  }

  static async fromFile({
    outputRoot = process.cwd(),
    relativeFilePath,
    validate = true,
    global = false,
    relativeDirPath: overrideDirPath,
  }: ToolRuleFromFileParams): Promise<ClaudecodeLegacyRule> {
    const paths = this.getSettablePaths({ global });
    const isRoot = relativeFilePath === paths.root.relativeFilePath;

    if (isRoot) {
      const rootDirPath = overrideDirPath ?? paths.root.relativeDirPath;
      const fileContent = await readFileContent(
        join(outputRoot, rootDirPath, paths.root.relativeFilePath),
      );

      return new ClaudecodeLegacyRule({
        outputRoot,
        relativeDirPath: rootDirPath,
        relativeFilePath: paths.root.relativeFilePath,
        fileContent,
        validate,
        root: true,
      });
    }

    if (!paths.nonRoot) {
      throw new Error(`nonRoot path is not set for ${relativeFilePath}`);
    }

    const relativePath = join(paths.nonRoot.relativeDirPath, relativeFilePath);
    const fileContent = await readFileContent(join(outputRoot, relativePath));
    return new ClaudecodeLegacyRule({
      outputRoot,
      relativeDirPath: paths.nonRoot.relativeDirPath,
      relativeFilePath: relativeFilePath,
      fileContent,
      validate,
      root: false,
    });
  }

  static fromRulesyncRule({
    outputRoot = process.cwd(),
    rulesyncRule,
    validate = true,
    global = false,
  }: ToolRuleFromRulesyncRuleParams): ClaudecodeLegacyRule {
    const paths = this.getSettablePaths({ global });
    return new ClaudecodeLegacyRule(
      this.buildToolRuleParamsDefault({
        outputRoot,
        rulesyncRule,
        validate,
        rootPath: paths.root,
        nonRootPath: paths.nonRoot,
      }),
    );
  }

  toRulesyncRule(): RulesyncRule {
    return this.toRulesyncRuleDefault();
  }

  validate(): ValidationResult {
    return { success: true, error: null };
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
    global = false,
  }: ToolRuleForDeletionParams): ClaudecodeLegacyRule {
    const paths = this.getSettablePaths({ global });
    const isRoot = relativeFilePath === paths.root.relativeFilePath;

    return new ClaudecodeLegacyRule({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      fileContent: "",
      validate: false,
      root: isRoot,
    });
  }

  protected static override readonly toolTarget = "claudecode-legacy";
}
