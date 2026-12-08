import { COPILOTCLI_PLUGIN_SKILLS_DIR } from "../../constants/plugin-paths.js";
import { CopilotcliSkill } from "./copilotcli-skill.js";
import type { ToolSkillSettablePaths } from "./tool-skill.js";

/**
 * Skill inside a Copilot CLI Agent Plugins 1.0 bundle
 * (`<plugin>/skills/<name>/SKILL.md`). Agent Plugins fixes skills to immediate
 * subdirectories of `skills/`, and Copilot CLI parses them like
 * `.github/skills/`, so the frontmatter is unchanged and the `copilotcli`
 * section of a Rulesync skill still applies.
 *
 * @see https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-plugin-reference
 */
export class CopilotcliPluginSkill extends CopilotcliSkill {
  protected static override readonly toolTarget = "copilotcli-plugin";

  static override getSettablePaths(): ToolSkillSettablePaths {
    return { relativeDirPath: COPILOTCLI_PLUGIN_SKILLS_DIR };
  }
}
