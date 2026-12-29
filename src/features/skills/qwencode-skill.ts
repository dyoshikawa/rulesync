import { AGENTSMD_SKILLS_DIR_PATH } from "../../constants/agentsmd-paths.js";
import { SKILL_FILE_NAME } from "../../constants/general.js";
import { QWENCODE_SKILLS_DIR_PATH } from "../../constants/qwencode-paths.js";
import { ValidationResult } from "../../types/ai-dir.js";
import { splitBraceAwareList } from "../../utils/brace-aware-list.js";
import * as v from "../../utils/valibot.js";
import { RulesyncSkill, RulesyncSkillFrontmatterInput, SkillFile } from "./rulesync-skill.js";
import {
  resolveDisableModelInvocation,
  resolveUserInvocable,
  resolveSkillPaths,
} from "./skills-utils.js";
import {
  ToolSkill,
  ToolSkillForDeletionParams,
  ToolSkillFromDirParams,
  ToolSkillFromRulesyncSkillParams,
  ToolSkillSettablePaths,
} from "./tool-skill.js";

export const QwencodeSkillFrontmatterSchema = v.looseObject({
  name: v.string(),
  description: v.string(),
  priority: v.optional(v.number()),
  paths: v.optional(v.union([v.string(), v.array(v.string())])),
  "user-invocable": v.optional(v.boolean()),
  "disable-model-invocation": v.optional(v.boolean()),
  // Fields Qwen Code's skill-manager parses from SKILL.md (issue #2407):
  // `allowedTools` auto-approves the listed permission rules while the skill
  // is active (v0.18.0); `model` overrides the model for the skill (v0.14.4);
  // `hooks` registers session-scoped hooks in the settings.json shape;
  // `when_to_use` feeds the SkillTool description; `argument-hint` is shown
  // in slash-command completion.
  allowedTools: v.optional(v.array(v.string())),
  model: v.optional(v.string()),
  hooks: v.optional(v.record(v.string(), v.unknown())),
  when_to_use: v.optional(v.string()),
  "argument-hint": v.optional(v.string()),
});

export type QwencodeSkillFrontmatter = v.InferOutput<typeof QwencodeSkillFrontmatterSchema>;

/**
 * Shape of the `qwencode` section stored inside a RulesyncSkill frontmatter.
 * The RulesyncSkill frontmatter schema is a `v.looseObject`, so this section is
 * accepted at runtime even though it is not part of `RulesyncSkillFrontmatterInput`.
 */
type QwencodeRulesyncSection = {
  priority?: number;
  paths?: string | string[];
  "user-invocable"?: boolean;
  "disable-model-invocation"?: boolean;
  allowedTools?: string[];
  model?: string;
  hooks?: Record<string, unknown>;
  when_to_use?: string;
  "argument-hint"?: string;
};

/**
 * Qwen Code's `parsePathsField` throws for any non-array `paths` value and the
 * throw drops the whole skill at load time, so a scalar authored in the
 * canonical config, one glob or a comma-separated list as other tools read it,
 * is split into an array on emit.
 */
function normalizeQwencodePaths(paths: string | string[]): string[] {
  return Array.isArray(paths) ? paths : splitBraceAwareList(paths);
}

export type QwencodeSkillParams = {
  outputRoot?: string;
  relativeDirPath?: string;
  dirName: string;
  frontmatter: QwencodeSkillFrontmatter;
  body: string;
  otherFiles?: SkillFile[];
  validate?: boolean;
  global?: boolean;
};

/**
 * Represents a Qwen Code skill directory.
 * Like Claude Code, Qwen Code skills are directories containing SKILL.md and
 * optional supporting files. Extends ToolSkill to inherit directory management
 * and security features from AiDir.
 */
export class QwencodeSkill extends ToolSkill {
  constructor({
    outputRoot = process.cwd(),
    relativeDirPath = QWENCODE_SKILLS_DIR_PATH,
    dirName,
    frontmatter,
    body,
    otherFiles = [],
    validate = true,
    global = false,
  }: QwencodeSkillParams) {
    super({
      outputRoot,
      relativeDirPath,
      dirName,
      mainFile: {
        name: SKILL_FILE_NAME,
        body,
        frontmatter: { ...frontmatter },
      },
      otherFiles,
      global,
    });

    if (validate) {
      const result = this.validate();
      if (!result.success) {
        throw result.error;
      }
    }
  }

  static getSettablePaths({
    global: _global = false,
  }: {
    global?: boolean;
  } = {}): ToolSkillSettablePaths {
    // Qwen Code reads project skills from `.qwen/skills/` and user skills from
    // `~/.qwen/skills/`; both share the relative path, with only the output
    // base differing. It also discovers the cross-tool Agent Skills root at
    // `<projectRoot>/.agents/skills/` and `~/.agents/skills/`
    // (`SKILL_PROVIDER_CONFIG_DIRS = ['.qwen', '.agents']`). That root is
    // import-only: rulesync never writes there for this target, so a skill
    // another tool put in the shared tree must not become an orphan deletion
    // candidate — least of all under the user's home directory. When the same
    // skill name exists in both roots, the Qwen-specific root wins, matching
    // Qwen Code's own "first directory wins" fold.
    // @see https://qwenlm.github.io/qwen-code-docs/en/users/features/skills/
    return {
      relativeDirPath: QWENCODE_SKILLS_DIR_PATH,
      importOnlySkillRoots: [AGENTSMD_SKILLS_DIR_PATH],
    };
  }

  getFrontmatter(): QwencodeSkillFrontmatter {
    const result = v.parse(QwencodeSkillFrontmatterSchema, this.requireMainFileFrontmatter());
    return result;
  }

  validate(): ValidationResult {
    return this.validateMainFileFrontmatter(QwencodeSkillFrontmatterSchema);
  }

  toRulesyncSkill(): RulesyncSkill {
    const frontmatter = this.getFrontmatter();
    const qwencodeSection: QwencodeRulesyncSection = {
      ...(frontmatter.priority !== undefined && { priority: frontmatter.priority }),
      ...(frontmatter.paths !== undefined && { paths: frontmatter.paths }),
      ...(frontmatter["user-invocable"] !== undefined && {
        "user-invocable": frontmatter["user-invocable"],
      }),
      ...(frontmatter["disable-model-invocation"] !== undefined && {
        "disable-model-invocation": frontmatter["disable-model-invocation"],
      }),
      ...(frontmatter.allowedTools !== undefined && { allowedTools: frontmatter.allowedTools }),
      ...(frontmatter.model !== undefined && { model: frontmatter.model }),
      ...(frontmatter.hooks !== undefined && { hooks: frontmatter.hooks }),
      ...(frontmatter.when_to_use !== undefined && { when_to_use: frontmatter.when_to_use }),
      ...(frontmatter["argument-hint"] !== undefined && {
        "argument-hint": frontmatter["argument-hint"],
      }),
    };
    const rulesyncFrontmatter: RulesyncSkillFrontmatterInput = {
      name: frontmatter.name,
      description: frontmatter.description,
      targets: ["*"],
      ...(Object.keys(qwencodeSection).length > 0 && { qwencode: qwencodeSection }),
    };

    return this.toRulesyncSkillWith(rulesyncFrontmatter);
  }

  static fromRulesyncSkill({
    outputRoot = process.cwd(),
    rulesyncSkill,
    validate = true,
    global = false,
  }: ToolSkillFromRulesyncSkillParams): QwencodeSkill {
    const rulesyncFrontmatter = rulesyncSkill.getFrontmatter();
    const qwencodeSection = (rulesyncFrontmatter as { qwencode?: QwencodeRulesyncSection })
      .qwencode;
    const resolvedDisableModelInvocation = resolveDisableModelInvocation({
      rootFrontmatter: rulesyncFrontmatter,
      section: qwencodeSection,
    });
    const resolvedUserInvocable = resolveUserInvocable({
      rootFrontmatter: rulesyncFrontmatter,
      section: qwencodeSection,
    });
    const paths = resolveSkillPaths({
      rootFrontmatter: rulesyncFrontmatter,
      section: qwencodeSection,
    });

    const qwencodeFrontmatter: QwencodeSkillFrontmatter = {
      name: rulesyncFrontmatter.name,
      description: rulesyncFrontmatter.description,
      ...(qwencodeSection?.priority !== undefined && { priority: qwencodeSection.priority }),
      ...(paths !== undefined && { paths: normalizeQwencodePaths(paths) }),
      ...(resolvedUserInvocable !== undefined && {
        "user-invocable": resolvedUserInvocable,
      }),
      ...(resolvedDisableModelInvocation !== undefined && {
        "disable-model-invocation": resolvedDisableModelInvocation,
      }),
      ...(qwencodeSection?.allowedTools !== undefined && {
        allowedTools: qwencodeSection.allowedTools,
      }),
      ...(qwencodeSection?.model !== undefined && { model: qwencodeSection.model }),
      ...(qwencodeSection?.hooks !== undefined && { hooks: qwencodeSection.hooks }),
      ...(qwencodeSection?.when_to_use !== undefined && {
        when_to_use: qwencodeSection.when_to_use,
      }),
      ...(qwencodeSection?.["argument-hint"] !== undefined && {
        "argument-hint": qwencodeSection["argument-hint"],
      }),
    };

    const settablePaths = QwencodeSkill.getSettablePaths({ global });

    return new QwencodeSkill({
      outputRoot,
      relativeDirPath: settablePaths.relativeDirPath,
      dirName: rulesyncSkill.getDirName(),
      frontmatter: qwencodeFrontmatter,
      body: rulesyncSkill.getBody(),
      otherFiles: rulesyncSkill.getOtherFiles(),
      validate,
      global,
    });
  }

  protected static override readonly toolTarget = "qwencode";

  static async fromDir(params: ToolSkillFromDirParams): Promise<QwencodeSkill> {
    return new QwencodeSkill(
      await this.loadStandardSkillParams({ params, schema: QwencodeSkillFrontmatterSchema }),
    );
  }

  static forDeletion(params: ToolSkillForDeletionParams): QwencodeSkill {
    return new QwencodeSkill(this.forDeletionParams(params));
  }
}
