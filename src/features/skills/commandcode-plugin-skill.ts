import { COMMANDCODE_PLUGIN_SKILLS_DIR } from "../../constants/plugin-paths.js";
import { CommandcodeSkill } from "./commandcode-skill.js";
import type { ToolSkillSettablePaths } from "./tool-skill.js";

/**
 * Skill inside a Command Code Agent Plugins 1.0 bundle
 * (`<plugin>/skills/<name>/SKILL.md`). Command Code reads one skill per
 * immediate child directory of `skills/` that holds a `SKILL.md`, with the
 * same frontmatter as `.commandcode/skills/`, so the `commandcode` section of
 * a Rulesync skill still applies.
 *
 * @see https://commandcode.ai/docs/plugins
 */
export class CommandcodePluginSkill extends CommandcodeSkill {
  protected static override readonly toolTarget = "commandcode-plugin";

  static override getSettablePaths(): ToolSkillSettablePaths {
    return { relativeDirPath: COMMANDCODE_PLUGIN_SKILLS_DIR };
  }
}
