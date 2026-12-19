import { WARPFACTORY_SKILLS_DIR_PATH } from "../../constants/warpfactory-paths.js";
import { AgentsSkillsSkill } from "./agentsskills-skill.js";
import { ToolSkillSettablePaths } from "./tool-skill.js";

/**
 * Warp Factories factory-wide skills: standard `SKILL.md` directories under
 * the factory definition's `skills/`, which every worker of the factory can
 * use. The file format is Warp's skill format (Agent Skills frontmatter), so
 * this target reuses {@link AgentsSkillsSkill} with the factory location.
 * Project scope only: a factory definition is a team resource with no
 * home-directory scope.
 *
 * @see https://docs.warp.dev/factories/factory-skills/
 */
export class WarpfactorySkill extends AgentsSkillsSkill {
  static override getSettablePaths(_options: { global?: boolean } = {}): ToolSkillSettablePaths {
    return { relativeDirPath: WARPFACTORY_SKILLS_DIR_PATH };
  }

  protected static override readonly toolTarget = "warpfactory";
}
