import { join } from "node:path";

import { MAKI_SKILLS_DIR_NAME, makiConfigDir } from "../../constants/maki-paths.js";
import { AgentsSkillsSkill } from "./agentsskills-skill.js";
import { ToolSkillSettablePaths } from "./tool-skill.js";

/**
 * Maki skills are directories holding a `SKILL.md` with optional `name` and
 * `description` frontmatter, so this target reuses {@link AgentsSkillsSkill}
 * with Maki's own locations: `.maki/skills/` (project) and
 * `~/.config/maki/skills/` (user). Maki also reads `.claude/skills/`,
 * `.opencode/skills/` and `.agents/skills/`, but those belong to other targets.
 *
 * @see https://maki.sh/docs/skills/
 */
export class MakiSkill extends AgentsSkillsSkill {
  static override getSettablePaths({
    global = false,
  }: { global?: boolean } = {}): ToolSkillSettablePaths {
    return { relativeDirPath: join(makiConfigDir({ global }), MAKI_SKILLS_DIR_NAME) };
  }

  protected static override readonly toolTarget = "maki";
}
