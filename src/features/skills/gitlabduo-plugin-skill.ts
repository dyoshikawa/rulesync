import { GITLABDUO_PLUGIN_SKILLS_DIR } from "../../constants/plugin-paths.js";
import { GitlabduoSkill } from "./gitlabduo-skill.js";
import type { ToolSkillSettablePaths } from "./tool-skill.js";

/**
 * Skill inside a GitLab Duo CLI plugin (`<plugin>/skills/<name>/SKILL.md`).
 * Duo reads plugin skills in the same Agent Skills format as project skills,
 * so the frontmatter is unchanged. A plugin has a single skills root, so the
 * project target's import-only `skills/` fallback does not apply here.
 *
 * @see https://docs.gitlab.com/user/gitlab_duo_cli/customize/#create-a-plugin
 */
export class GitlabduoPluginSkill extends GitlabduoSkill {
  protected static override readonly toolTarget = "gitlabduo-plugin";

  static override getSettablePaths(): ToolSkillSettablePaths {
    return { relativeDirPath: GITLABDUO_PLUGIN_SKILLS_DIR };
  }
}
