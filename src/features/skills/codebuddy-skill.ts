import { AGENTSMD_SKILLS_DIR_PATH } from "../../constants/agentsmd-paths.js";
import { CODEBUDDY_SKILLS_DIR_PATH } from "../../constants/codebuddy-paths.js";
import { SKILL_FILE_NAME } from "../../constants/general.js";
import { ValidationResult } from "../../types/ai-dir.js";
import * as v from "../../utils/valibot.js";
import { RulesyncSkill, RulesyncSkillFrontmatterInput, SkillFile } from "./rulesync-skill.js";
import { resolveDisableModelInvocation, resolveUserInvocable } from "./skills-utils.js";
import {
  ToolSkill,
  ToolSkillForDeletionParams,
  ToolSkillFromDirParams,
  ToolSkillFromRulesyncSkillParams,
  ToolSkillSettablePaths,
} from "./tool-skill.js";

// CodeBuddy Code skill frontmatter. Every field is optional upstream: `name`
// falls back to the directory name and `description` may be omitted. The
// documented optional keys (`allowed-tools`, `context`, `agent`, `model`,
// `hooks`, ...) pass through the `codebuddy` section; the looseObject keeps
// them, and any future key, on import.
// @see https://www.codebuddy.ai/docs/cli/skills
const CodebuddySkillFrontmatterSchema = v.looseObject({
  name: v.optional(v.string()),
  description: v.optional(v.string()),
  "disable-model-invocation": v.optional(v.boolean()),
  "user-invocable": v.optional(v.boolean()),
});

export type CodebuddySkillFrontmatter = v.InferOutput<typeof CodebuddySkillFrontmatterSchema>;

type CodebuddySkillSection = Record<string, unknown> & {
  "disable-model-invocation"?: boolean;
  "user-invocable"?: boolean;
};

export type CodebuddySkillParams = {
  outputRoot?: string;
  relativeDirPath?: string;
  dirName: string;
  frontmatter: CodebuddySkillFrontmatter;
  body: string;
  otherFiles?: SkillFile[];
  validate?: boolean;
  global?: boolean;
};

/**
 * Represents a CodeBuddy Code skill directory.
 *
 * CodeBuddy Code discovers `<name>/SKILL.md` directories under
 * `.codebuddy/skills/` (project scope) and `~/.codebuddy/skills/` (user scope);
 * supporting files next to `SKILL.md` are carried along. Since 2.192.0 it also
 * reads the shared `.agents/skills/` (project) and `~/.agents/skills/` (user).
 *
 * @see https://www.codebuddy.ai/docs/cli/skills
 */
export class CodebuddySkill extends ToolSkill {
  constructor({
    outputRoot = process.cwd(),
    relativeDirPath = CODEBUDDY_SKILLS_DIR_PATH,
    dirName,
    frontmatter,
    body,
    otherFiles = [],
    validate = true,
    global = false,
  }: CodebuddySkillParams) {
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
    // The same relative path serves both scopes; the processor supplies the
    // home directory as outputRoot in global mode (`~/.codebuddy/skills`).
    //
    // CodeBuddy Code 2.192.0+ also discovers the shared `.agents/skills` at both
    // scopes, and its own directory wins a name clash within a scope. The shared
    // tree belongs to other tools too, so it is only read on import: never
    // written, and never swept by `--delete`.
    // @see https://www.codebuddy.ai/docs/cli/release-notes/v2.192.0
    return {
      relativeDirPath: CODEBUDDY_SKILLS_DIR_PATH,
      importOnlySkillRoots: [AGENTSMD_SKILLS_DIR_PATH],
    };
  }

  getFrontmatter(): CodebuddySkillFrontmatter {
    return v.parse(CodebuddySkillFrontmatterSchema, this.requireMainFileFrontmatter());
  }

  validate(): ValidationResult {
    return this.validateMainFileFrontmatter(CodebuddySkillFrontmatterSchema);
  }

  toRulesyncSkill(): RulesyncSkill {
    // `name` falls back to the directory name and `description` to an empty
    // string, matching how CodeBuddy Code itself treats a SKILL.md without
    // them. Everything else is lifted into the `codebuddy` section so it
    // survives the round-trip.
    const { name, description, ...codebuddySection } = this.getFrontmatter();
    const rulesyncFrontmatter: RulesyncSkillFrontmatterInput = {
      name: name ?? this.getDirName(),
      description: description ?? "",
      targets: ["*"],
      ...(Object.keys(codebuddySection).length > 0 && { codebuddy: codebuddySection }),
    };

    return this.toRulesyncSkillWith(rulesyncFrontmatter);
  }

  static fromRulesyncSkill({
    outputRoot = process.cwd(),
    rulesyncSkill,
    validate = true,
    global = false,
  }: ToolSkillFromRulesyncSkillParams): CodebuddySkill {
    const settablePaths = CodebuddySkill.getSettablePaths({ global });
    const rulesyncFrontmatter = rulesyncSkill.getFrontmatter();

    // Canonical name/description always win over a stray same-named key in
    // the `codebuddy` section; the shared `disable-model-invocation` /
    // `user-invocable` defaults apply unless the section overrides them.
    const {
      name: _sectionName,
      description: _sectionDescription,
      ...codebuddySection
    }: CodebuddySkillSection = rulesyncFrontmatter.codebuddy ?? {};
    const disableModelInvocation = resolveDisableModelInvocation({
      rootFrontmatter: rulesyncFrontmatter,
      section: codebuddySection,
    });
    const userInvocable = resolveUserInvocable({
      rootFrontmatter: rulesyncFrontmatter,
      section: codebuddySection,
    });
    const codebuddyFrontmatter: CodebuddySkillFrontmatter = {
      name: rulesyncFrontmatter.name,
      description: rulesyncFrontmatter.description,
      ...codebuddySection,
      ...(disableModelInvocation !== undefined && {
        "disable-model-invocation": disableModelInvocation,
      }),
      ...(userInvocable !== undefined && { "user-invocable": userInvocable }),
    };

    return new CodebuddySkill({
      outputRoot,
      relativeDirPath: settablePaths.relativeDirPath,
      dirName: rulesyncSkill.getDirName(),
      frontmatter: codebuddyFrontmatter,
      body: rulesyncSkill.getBody(),
      otherFiles: rulesyncSkill.getOtherFiles(),
      validate,
      global,
    });
  }

  protected static override readonly toolTarget = "codebuddy";

  static async fromDir(params: ToolSkillFromDirParams): Promise<CodebuddySkill> {
    return new CodebuddySkill(
      await this.loadStandardSkillParams({ params, schema: CodebuddySkillFrontmatterSchema }),
    );
  }

  static forDeletion(params: ToolSkillForDeletionParams): CodebuddySkill {
    return new CodebuddySkill(this.forDeletionParams(params));
  }
}
