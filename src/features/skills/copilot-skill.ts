import {
  COPILOT_SKILLS_DIR_PATH,
  COPILOT_SKILLS_GLOBAL_DIR_PATH,
} from "../../constants/copilot-paths.js";
import { SKILL_FILE_NAME } from "../../constants/general.js";
import { ValidationResult } from "../../types/ai-dir.js";
import type { FlattenedCommandNaming } from "../../types/features.js";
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

export const CopilotSkillFrontmatterSchema = v.looseObject({
  name: v.string(),
  description: v.string(),
  license: v.optional(v.string()),
  // Pre-approved tools the agent may run without per-use confirmation.
  // https://docs.github.com/en/copilot/how-tos/copilot-on-github/customize-copilot/customize-cloud-agent/add-skills
  "allowed-tools": v.optional(v.union([v.string(), v.array(v.string())])),
  // Hint shown for the skill's expected arguments.
  // https://code.visualstudio.com/docs/agent-customization/agent-skills
  "argument-hint": v.optional(v.string()),
  // The two invocation gates: `user-invocable` (default true) controls
  // `/SKILL-NAME`, `disable-model-invocation` (default false) stops the agent
  // from picking the skill up on its own.
  "user-invocable": v.optional(v.boolean()),
  "disable-model-invocation": v.optional(v.boolean()),
  // Experimental execution context, `fork` to run the skill in a forked
  // session. Added in VS Code 1.118. Typed as a free string rather than the one
  // documented literal so a value added later still round-trips.
  // https://code.visualstudio.com/updates/v1_118
  context: v.optional(v.string()),
});

export type CopilotSkillFrontmatter = v.InferOutput<typeof CopilotSkillFrontmatterSchema>;

export type CopilotSkillParams = {
  outputRoot?: string;
  relativeDirPath?: string;
  dirName: string;
  frontmatter: CopilotSkillFrontmatter;
  body: string;
  otherFiles?: SkillFile[];
  validate?: boolean;
  global?: boolean;
};

/**
 * Represents a GitHub Copilot skill directory.
 *
 * Copilot discovers project skills from `.github/skills/` and personal/global
 * skills from `~/.copilot/skills/`. Each skill is a directory containing a
 * `SKILL.md` file with `name`/`description` frontmatter.
 * https://docs.github.com/en/copilot/concepts/agents/about-agent-skills
 */
export class CopilotSkill extends ToolSkill {
  constructor({
    outputRoot = process.cwd(),
    relativeDirPath = COPILOT_SKILLS_DIR_PATH,
    dirName,
    frontmatter,
    body,
    otherFiles = [],
    validate = true,
    global = false,
  }: CopilotSkillParams) {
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

  getFrontmatter(): CopilotSkillFrontmatter {
    const result = v.parse(CopilotSkillFrontmatterSchema, this.requireMainFileFrontmatter());
    return result;
  }

  validate(): ValidationResult {
    return this.validateMainFileFrontmatter(CopilotSkillFrontmatterSchema);
  }

  toRulesyncSkill(): RulesyncSkill {
    const frontmatter = this.getFrontmatter();
    // `name` and `description` have canonical homes; everything else — the
    // documented Copilot fields and any key beyond the schema a hand-written
    // SKILL.md carries — rides the tool-scoped `copilot` section so it survives
    // the round-trip instead of being erased on the next generate.
    const { name, description, ...copilotSection } = frontmatter;
    const rulesyncFrontmatter: RulesyncSkillFrontmatterInput = {
      name,
      description,
      targets: ["*"],
      ...(Object.keys(copilotSection).length > 0 && { copilot: copilotSection }),
    };

    return this.toRulesyncSkillWith(rulesyncFrontmatter);
  }

  static fromRulesyncSkill({
    outputRoot = process.cwd(),
    rulesyncSkill,
    validate = true,
    global = false,
  }: ToolSkillFromRulesyncSkillParams): CopilotSkill {
    const settablePaths = CopilotSkill.getSettablePaths({ global });
    const rulesyncFrontmatter = rulesyncSkill.getFrontmatter();
    const copilotSection = rulesyncFrontmatter.copilot;
    const resolvedUserInvocable = resolveUserInvocable({
      rootFrontmatter: rulesyncFrontmatter,
      section: copilotSection,
    });
    const resolvedDisableModelInvocation = resolveDisableModelInvocation({
      rootFrontmatter: rulesyncFrontmatter,
      section: copilotSection,
    });
    // `license` is the only Agent Skills standard field Copilot models; it
    // falls back to the root-level rulesync value when the section omits it.
    const license = resolveLicense({
      rootFrontmatter: rulesyncFrontmatter,
      section: copilotSection,
    });

    // The two invocation gates and `license` are resolved against the shared
    // top-level fields, so they are dropped here and written back from the
    // resolvers.
    const {
      "user-invocable": _userInvocable,
      "disable-model-invocation": _disableModelInvocation,
      license: _license,
      ...copilotFields
    } = copilotSection ?? {};

    const copilotFrontmatter: CopilotSkillFrontmatter = {
      // The section is written first so the canonical `name`/`description` and
      // the resolved fields still own their keys.
      ...copilotFields,
      name: rulesyncFrontmatter.name,
      description: rulesyncFrontmatter.description,
      ...(license !== undefined && { license }),
      ...(resolvedUserInvocable !== undefined && { "user-invocable": resolvedUserInvocable }),
      ...(resolvedDisableModelInvocation !== undefined && {
        "disable-model-invocation": resolvedDisableModelInvocation,
      }),
    };

    return new CopilotSkill({
      outputRoot,
      relativeDirPath: settablePaths.relativeDirPath,
      dirName: rulesyncSkill.getDirName(),
      frontmatter: copilotFrontmatter,
      body: rulesyncSkill.getBody(),
      otherFiles: rulesyncSkill.getOtherFiles(),
      validate,
      global,
    });
  }

  protected static override readonly toolTarget = "copilot";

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

  static async fromDir(params: ToolSkillFromDirParams): Promise<CopilotSkill> {
    return new CopilotSkill(
      await this.loadStandardSkillParams({ params, schema: CopilotSkillFrontmatterSchema }),
    );
  }

  static forDeletion(params: ToolSkillForDeletionParams): CopilotSkill {
    return new CopilotSkill(this.forDeletionParams(params));
  }
}
