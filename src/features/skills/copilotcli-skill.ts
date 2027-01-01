import {
  COPILOT_SKILLS_DIR_PATH,
  COPILOT_SKILLS_GLOBAL_DIR_PATH,
} from "../../constants/copilot-paths.js";
import { SKILL_FILE_NAME } from "../../constants/general.js";
import { ValidationResult } from "../../types/ai-dir.js";
import type { FlattenedCommandNaming } from "../../types/features.js";
import type { ToolTarget } from "../../types/tool-targets.js";
import type { Logger } from "../../utils/logger.js";
import * as v from "../../utils/valibot.js";
import type { OnCommandMatch } from "../commands/command-skill-ownership.js";
import { isCopilotCommandSkillDir } from "../commands/copilot-command-skill-ownership.js";
import { RulesyncSkill, RulesyncSkillFrontmatterInput, SkillFile } from "./rulesync-skill.js";
import {
  resolveDisableModelInvocation,
  resolveLicense,
  resolveUserInvocable,
} from "./skills-utils.js";
import {
  ToolSkill,
  ToolSkillForDeletionParams,
  ToolSkillFromDirParams,
  ToolSkillFromRulesyncSkillParams,
  ToolSkillSettablePaths,
} from "./tool-skill.js";

export const CopilotcliSkillFrontmatterSchema = v.looseObject({
  name: v.string(),
  description: v.string(),
  license: v.optional(v.string()),
  // Pre-approved tools the agent may run without per-use confirmation.
  // https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-skills
  "allowed-tools": v.optional(v.union([v.string(), v.array(v.string())])),
  // Hint shown for the skill's expected arguments. Added in Copilot CLI v1.0.62
  // (2026-06-13). https://github.com/github/copilot-cli/blob/main/changelog.md
  "argument-hint": v.optional(v.string()),
  // Whether users can invoke the skill with `/SKILL-NAME` (default true).
  // v1.0.71 (2026-07-16) marks disabled skills in `copilot skill list`.
  "user-invocable": v.optional(v.boolean()),
  // Prevent the agent from automatically invoking the skill (default false).
  // v1.0.74 (2026-07-23) "fully honors" the flag.
  // https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference
  "disable-model-invocation": v.optional(v.boolean()),
});

export type CopilotcliSkillFrontmatter = v.InferOutput<typeof CopilotcliSkillFrontmatterSchema>;

export type CopilotcliSkillParams = {
  outputRoot?: string;
  relativeDirPath?: string;
  dirName: string;
  frontmatter: CopilotcliSkillFrontmatter;
  body: string;
  otherFiles?: SkillFile[];
  validate?: boolean;
  global?: boolean;
};

/**
 * Represents a GitHub Copilot CLI skill directory.
 *
 * Copilot CLI discovers project skills from `.github/skills/` (shared with the
 * Copilot IDE target) and personal/global skills from `~/.copilot/skills/`. Each
 * skill is a directory containing a `SKILL.md` file with `name`/`description`
 * frontmatter. https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-skills
 */
export class CopilotcliSkill extends ToolSkill {
  constructor({
    outputRoot = process.cwd(),
    relativeDirPath = COPILOT_SKILLS_DIR_PATH,
    dirName,
    frontmatter,
    body,
    otherFiles = [],
    validate = true,
    global = false,
  }: CopilotcliSkillParams) {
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

  static getSettablePaths(options?: { global?: boolean }): ToolSkillSettablePaths {
    if (options?.global) {
      return {
        relativeDirPath: COPILOT_SKILLS_GLOBAL_DIR_PATH,
      };
    }
    return {
      relativeDirPath: COPILOT_SKILLS_DIR_PATH,
    };
  }

  getFrontmatter(): CopilotcliSkillFrontmatter {
    const result = v.parse(CopilotcliSkillFrontmatterSchema, this.requireMainFileFrontmatter());
    return result;
  }

  validate(): ValidationResult {
    return this.validateMainFileFrontmatter(CopilotcliSkillFrontmatterSchema);
  }

  toRulesyncSkill(): RulesyncSkill {
    const frontmatter = this.getFrontmatter();
    // `name` and `description` have canonical homes; everything else — the
    // documented Copilot CLI fields and any key beyond the schema a
    // hand-written SKILL.md carries — rides the tool-scoped `copilotcli`
    // section so it survives the round-trip instead of being erased on the
    // next generate.
    const { name, description, ...copilotcliSection } = frontmatter;
    const rulesyncFrontmatter: RulesyncSkillFrontmatterInput = {
      name,
      description,
      targets: ["*"],
      ...(Object.keys(copilotcliSection).length > 0 && { copilotcli: copilotcliSection }),
    };

    return this.toRulesyncSkillWith(rulesyncFrontmatter);
  }

  static fromRulesyncSkill({
    outputRoot = process.cwd(),
    rulesyncSkill,
    validate = true,
    global = false,
  }: ToolSkillFromRulesyncSkillParams): CopilotcliSkill {
    const settablePaths = this.getSettablePaths({ global });
    const rulesyncFrontmatter = rulesyncSkill.getFrontmatter();
    const copilotcliSection = rulesyncFrontmatter.copilotcli;
    const resolvedUserInvocable = resolveUserInvocable({
      rootFrontmatter: rulesyncFrontmatter,
      section: copilotcliSection,
    });
    const resolvedDisableModelInvocation = resolveDisableModelInvocation({
      rootFrontmatter: rulesyncFrontmatter,
      section: copilotcliSection,
    });
    // `license` is the only Agent Skills standard field Copilot CLI models; it
    // falls back to the root-level rulesync value when the section omits it.
    const license = resolveLicense({
      rootFrontmatter: rulesyncFrontmatter,
      section: copilotcliSection,
    });

    // The two invocation gates and `license` are resolved against the shared
    // top-level fields, so they are dropped here and written back from the
    // resolvers.
    const {
      "user-invocable": _userInvocable,
      "disable-model-invocation": _disableModelInvocation,
      license: _license,
      ...copilotcliFields
    } = copilotcliSection ?? {};

    const copilotcliFrontmatter: CopilotcliSkillFrontmatter = {
      // The section is written first so the canonical `name`/`description` and
      // the resolved fields still own their keys.
      ...copilotcliFields,
      name: rulesyncFrontmatter.name,
      description: rulesyncFrontmatter.description,
      ...(license !== undefined && { license }),
      ...(resolvedUserInvocable !== undefined && { "user-invocable": resolvedUserInvocable }),
      ...(resolvedDisableModelInvocation !== undefined && {
        "disable-model-invocation": resolvedDisableModelInvocation,
      }),
    };

    return new CopilotcliSkill({
      outputRoot,
      relativeDirPath: settablePaths.relativeDirPath,
      dirName: rulesyncSkill.getDirName(),
      frontmatter: copilotcliFrontmatter,
      body: rulesyncSkill.getBody(),
      otherFiles: rulesyncSkill.getOtherFiles(),
      validate,
      global,
    });
  }

  protected static override readonly toolTarget: ToolTarget = "copilotcli";

  /**
   * Copilot commands are emitted into the project `.github/skills/` tree (and
   * the global `~/.copilot/skills/` tree) as `<name>/SKILL.md` (see
   * `CopilotCommand`), so a directory there matching a
   * current rulesync command that targets `copilot` is owned by the commands
   * feature: it must not be imported as a skill nor deleted as an orphan
   * skill — unless a rulesync skill of the same name takes precedence over the
   * command. A global directory that cannot be read stays a skill, with a
   * warning through `logger`.
   */
  static async isDirOwned({
    outputRoot,
    relativeDirPath,
    dirName,
    inputRoots,
    global,
    logger,
    flattenedCommandNaming = "basename",
    onCommandMatch,
  }: {
    outputRoot: string;
    relativeDirPath: string;
    dirName: string;
    inputRoots: readonly string[];
    global: boolean;
    logger?: Logger;
    flattenedCommandNaming?: FlattenedCommandNaming;
    onCommandMatch?: OnCommandMatch;
  }): Promise<boolean> {
    return !(await isCopilotCommandSkillDir({
      outputRoot,
      relativeDirPath,
      dirName,
      inputRoots,
      global,
      logger,
      flattenedCommandNaming,
      onCommandMatch,
    }));
  }

  static async fromDir(params: ToolSkillFromDirParams): Promise<CopilotcliSkill> {
    return new CopilotcliSkill(
      await this.loadStandardSkillParams({ params, schema: CopilotcliSkillFrontmatterSchema }),
    );
  }

  static forDeletion(params: ToolSkillForDeletionParams): CopilotcliSkill {
    return new CopilotcliSkill(this.forDeletionParams(params));
  }
}
