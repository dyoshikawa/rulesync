import { join } from "node:path";

import { COPILOT_DIR, COPILOT_RULE_FILE_NAME, GITHUB_DIR } from "../../constants/copilot-paths.js";
import { RULESYNC_RULES_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import { ValidationResult } from "../../types/ai-file.js";
import { ToolTarget } from "../../types/tool-targets.js";
import { splitBraceAwareList } from "../../utils/brace-aware-list.js";
import { formatError } from "../../utils/error.js";
import { readFileContent, toPosixPath } from "../../utils/file.js";
import {
  parseFrontmatter,
  stringifyFrontmatter,
  validateFrontmatterSchema,
} from "../../utils/frontmatter.js";
import * as v from "../../utils/valibot.js";
import { warnOnImportedGlobsWithoutPattern } from "./imported-globs.js";
import { RulesyncRule, RulesyncRuleFrontmatter } from "./rulesync-rule.js";
import {
  ToolRule,
  ToolRuleForDeletionParams,
  ToolRuleFromFileParams,
  ToolRuleFromRulesyncRuleParams,
  ToolRuleParams,
  ToolRuleSettablePaths,
  ToolRuleSettablePathsGlobal,
} from "./tool-rule.js";

// looseObject preserves unknown keys during parsing, so a hand-written
// `*.instructions.md` carrying a field rulesync does not model imports with it
// intact instead of losing it on the next generate.
export const CopilotRuleFrontmatterSchema = v.looseObject({
  description: v.optional(v.string()),
  applyTo: v.optional(v.string()),
  // Display name shown in the UI; defaults to the file name when absent.
  // https://code.visualstudio.com/docs/agent-customization/custom-instructions
  name: v.optional(v.string()),
  // Documented values are `code-review` and `cloud-agent`; `coding-agent` is kept
  // as a deprecated alias so existing configs still import.
  // https://docs.github.com/en/copilot/how-tos/configure-custom-instructions/add-repository-instructions
  excludeAgent: v.optional(
    v.union([v.literal("code-review"), v.literal("cloud-agent"), v.literal("coding-agent")]),
  ),
});

export type CopilotRuleFrontmatter = v.InferOutput<typeof CopilotRuleFrontmatterSchema>;

export type CopilotRuleParams = Omit<ToolRuleParams, "fileContent"> & {
  frontmatter: CopilotRuleFrontmatter;
  body: string;
};

export type CopilotRuleSettablePaths = Omit<ToolRuleSettablePaths, "root"> & {
  root: {
    relativeDirPath: string;
    relativeFilePath: string;
  };
  nonRoot: {
    relativeDirPath: string;
  };
};

export type CopilotRuleSettablePathsGlobal = ToolRuleSettablePathsGlobal & {
  nonRoot: {
    relativeDirPath: string;
  };
};

// toPosixPath converts backslashes to forward slashes so paths compare
// equally on Windows and POSIX. The extra slash collapse covers a
// mixed-separator edge case where `node:path.join` on POSIX treats a
// trailing backslash as a literal character: joining `.github\\` (one
// literal backslash) with `copilot-instructions.md` produces
// `.github\\/copilot-instructions.md`, which becomes
// `.github//copilot-instructions.md` after `toPosixPath`. The slash
// collapse below normalizes that back to a single `/` so the result
// compares equal to the canonical `.github/copilot-instructions.md`.
const normalizeRelativePath = (p: string): string => toPosixPath(p).replace(/\/+/g, "/");

type RelativePathParts = { dir: string; file: string };

const sameRelativePath = (left: RelativePathParts, right: RelativePathParts): boolean =>
  normalizeRelativePath(join(left.dir, left.file)) ===
  normalizeRelativePath(join(right.dir, right.file));

/**
 * Rule generator for GitHub Copilot
 *
 * Generates instruction files based on rulesync rule content.
 * Supports both root and non-root instruction files.
 *
 * Instruction file format:
 * - {project}/.github/copilot-instructions.md (root: true, no frontmatter)
 * - {project}/.github/instructions/*.instructions.md (root: false, with frontmatter)
 */
export class CopilotRule extends ToolRule {
  private readonly frontmatter: CopilotRuleFrontmatter;
  private readonly body: string;

  static getSettablePaths(
    options: {
      global?: boolean;
    } = {},
  ): CopilotRuleSettablePaths | CopilotRuleSettablePathsGlobal {
    if (options.global) {
      return {
        root: {
          relativeDirPath: join(COPILOT_DIR, "."),
          relativeFilePath: COPILOT_RULE_FILE_NAME,
        },
        nonRoot: {
          relativeDirPath: join(COPILOT_DIR, "instructions"),
        },
      };
    }
    return {
      root: {
        relativeDirPath: join(GITHUB_DIR, "."),
        relativeFilePath: COPILOT_RULE_FILE_NAME,
      },
      nonRoot: {
        relativeDirPath: join(GITHUB_DIR, "instructions"),
      },
    };
  }

  constructor({ frontmatter, body, ...rest }: CopilotRuleParams) {
    // Set properties before calling super to ensure they're available for validation
    if (rest.validate) {
      const result = v.safeParse(CopilotRuleFrontmatterSchema, frontmatter);
      if (!result.success) {
        throw new Error(
          `Invalid frontmatter in ${join(rest.relativeDirPath, rest.relativeFilePath)}: ${formatError(result.error)}`,
        );
      }
    }

    super({
      ...rest,
      // If the rule is a root rule, the file content does not contain frontmatter.
      fileContent: rest.root ? body : stringifyFrontmatter(body, frontmatter),
    });

    this.frontmatter = frontmatter;
    this.body = body;
  }

  toRulesyncRule(): RulesyncRule {
    // Convert applyTo field to globs array.
    // Only set globs when the source Copilot frontmatter actually specified
    // applyTo. Root files generated by rulesync have no frontmatter, so we
    // must not inject a bogus ["**/*"] during import — otherwise the
    // generate → import roundtrip would silently add globs to root rules and
    // break idempotency.
    let globs: string[] | undefined;
    if (this.frontmatter.applyTo) {
      // Split comma-separated glob patterns
      globs = splitBraceAwareList(this.frontmatter.applyTo);
      warnOnImportedGlobsWithoutPattern({
        toolName: "Copilot",
        field: "applyTo",
        value: this.frontmatter.applyTo,
        globs,
        filePath: this.getFilePath(),
      });
    }

    // `description` and `applyTo` have canonical homes; everything else —
    // `name`, `excludeAgent`, and any field beyond the schema — rides the
    // tool-scoped `copilot` section so it survives the round-trip.
    const { description, applyTo: _applyTo, ...copilotFields } = this.frontmatter;

    const rulesyncFrontmatter: RulesyncRuleFrontmatter = {
      targets: ["*"],
      root: this.isRoot(),
      description,
      globs,
      ...(Object.keys(copilotFields).length > 0 && { copilot: copilotFields }),
    };

    // Strip .instructions.md extension and normalize to .md
    const originalFilePath = this.getRelativeFilePath();
    const relativeFilePath = originalFilePath.replace(/\.instructions\.md$/, ".md");

    return new RulesyncRule({
      outputRoot: this.getOutputRoot(),
      frontmatter: rulesyncFrontmatter,
      body: this.body,
      relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
      relativeFilePath,
      validate: true,
    });
  }

  static fromRulesyncRule({
    outputRoot = process.cwd(),
    rulesyncRule,
    validate = true,
    global = false,
  }: ToolRuleFromRulesyncRuleParams): CopilotRule {
    const rulesyncFrontmatter = rulesyncRule.getFrontmatter();
    const root = rulesyncFrontmatter.root;
    const paths = this.getSettablePaths({ global });

    const copilotFrontmatter: CopilotRuleFrontmatter = {
      // The `copilot` section is written first so the canonical `description`
      // and `globs` still own their two keys.
      ...rulesyncFrontmatter.copilot,
      description: rulesyncFrontmatter.description,
      applyTo: rulesyncFrontmatter.globs?.length ? rulesyncFrontmatter.globs.join(",") : undefined,
    };

    // Generate proper file content with Copilot specific frontmatter
    const body = rulesyncRule.getBody();

    if (root) {
      // Root file: .github/copilot-instructions.md (no frontmatter for root file)
      return new CopilotRule({
        outputRoot: outputRoot,
        frontmatter: {},
        body,
        relativeDirPath: paths.root.relativeDirPath,
        relativeFilePath: paths.root.relativeFilePath,
        validate,
        root,
      });
    }

    if (!paths.nonRoot) {
      throw new Error(`nonRoot path is not set for ${rulesyncRule.getRelativeFilePath()}`);
    }

    // Generate filename with .instructions.md extension
    const originalFileName = rulesyncRule.getRelativeFilePath();
    const nameWithoutExt = originalFileName.replace(/\.md$/, "");
    const newFileName = `${nameWithoutExt}.instructions.md`;

    return new CopilotRule({
      outputRoot: outputRoot,
      frontmatter: copilotFrontmatter,
      body,
      relativeDirPath: paths.nonRoot.relativeDirPath,
      relativeFilePath: newFileName,
      validate,
      root,
    });
  }

  static async fromFile({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
    validate = true,
    global = false,
  }: ToolRuleFromFileParams): Promise<CopilotRule> {
    const paths = this.getSettablePaths({ global });
    const isRoot = relativeDirPath
      ? sameRelativePath(
          { dir: relativeDirPath, file: relativeFilePath },
          { dir: paths.root.relativeDirPath, file: paths.root.relativeFilePath },
        )
      : relativeFilePath === paths.root.relativeFilePath;
    const resolvedRelativeDirPath =
      relativeDirPath ??
      (isRoot
        ? paths.root.relativeDirPath
        : (paths.nonRoot?.relativeDirPath ?? paths.root.relativeDirPath));

    if (isRoot) {
      const relativePath = join(paths.root.relativeDirPath, paths.root.relativeFilePath);
      const filePath = join(outputRoot, relativePath);
      const fileContent = await readFileContent(filePath);
      // Root file: no frontmatter expected
      return new CopilotRule({
        outputRoot: outputRoot,
        relativeDirPath: paths.root.relativeDirPath,
        relativeFilePath: paths.root.relativeFilePath,
        frontmatter: {},
        body: fileContent.trim(),
        validate,
        root: isRoot,
      });
    }

    if (!paths.nonRoot) {
      throw new Error(`nonRoot path is not set for ${relativeFilePath}`);
    }

    const relativePath = join(resolvedRelativeDirPath, relativeFilePath);
    const filePath = join(outputRoot, relativePath);
    const fileContent = await readFileContent(filePath);

    const { frontmatter, body: content } = parseFrontmatter(fileContent, filePath);

    // Validate frontmatter using CopilotRuleFrontmatterSchema
    const result = v.safeParse(CopilotRuleFrontmatterSchema, frontmatter);
    if (!result.success) {
      throw new Error(`Invalid frontmatter in ${filePath}: ${formatError(result.error)}`);
    }

    return new CopilotRule({
      outputRoot: outputRoot,
      relativeDirPath: resolvedRelativeDirPath,
      relativeFilePath: relativeFilePath.endsWith(".instructions.md")
        ? relativeFilePath
        : relativeFilePath.replace(/\.md$/, ".instructions.md"),
      frontmatter: result.data,
      body: content.trim(),
      validate,
      root: isRoot,
    });
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
    global = false,
  }: ToolRuleForDeletionParams): CopilotRule {
    const paths = this.getSettablePaths({ global });
    const isRoot = sameRelativePath(
      { dir: relativeDirPath, file: relativeFilePath },
      { dir: paths.root.relativeDirPath, file: paths.root.relativeFilePath },
    );

    return new CopilotRule({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      frontmatter: {},
      body: "",
      validate: false,
      root: isRoot,
    });
  }

  validate(): ValidationResult {
    // Check if frontmatter is set (may be undefined during construction)
    if (!this.frontmatter) {
      return { success: true, error: null };
    }

    return validateFrontmatterSchema({
      schema: CopilotRuleFrontmatterSchema,
      frontmatter: this.frontmatter,
      relativeDirPath: this.relativeDirPath,
      relativeFilePath: this.relativeFilePath,
    });
  }

  getFrontmatter(): CopilotRuleFrontmatter {
    return this.frontmatter;
  }

  getBody(): string {
    return this.body;
  }

  protected static override readonly toolTarget: ToolTarget = "copilot";
}
