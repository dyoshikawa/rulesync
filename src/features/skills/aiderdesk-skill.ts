import { AIDERDESK_SKILLS_DIR_PATH } from "../../constants/aiderdesk-paths.js";
import { AgentsSkillsSkill } from "./agentsskills-skill.js";
import { ToolSkillSettablePaths } from "./tool-skill.js";

/**
 * AiderDesk skills follow the Agent Skills layout (`<name>/SKILL.md` with
 * `name` and `description` frontmatter), so this target reuses
 * {@link AgentsSkillsSkill} with AiderDesk's own locations:
 * `.aider-desk/skills/` (project) and `~/.aider-desk/skills/` (global). A
 * project skill overrides a global one of the same name. The agent profile
 * must have "Use Skills Tools" enabled for skills to be offered.
 *
 * @see https://github.com/magiksoft/aider-desk/blob/main/docs-site/docs/agent-mode/skills.md
 */
export class AiderdeskSkill extends AgentsSkillsSkill {
  static override getSettablePaths(_options: { global?: boolean } = {}): ToolSkillSettablePaths {
    // The same relative path under the project root and the home directory.
    return { relativeDirPath: AIDERDESK_SKILLS_DIR_PATH };
  }

  protected static override readonly toolTarget = "aiderdesk";
}
