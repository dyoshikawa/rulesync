import { FX_SKILLS_DIR_PATH } from "../../constants/fx-paths.js";
import { AgentsSkillsSkill } from "./agentsskills-skill.js";
import { ToolSkillSettablePaths } from "./tool-skill.js";

/**
 * fx skills are directories holding a `SKILL.md`, so this target reuses
 * {@link AgentsSkillsSkill} with fx's user location `~/.fx/skills/`. Global
 * scope only: in a project fx also reads `.agents/skills/` and
 * `.claude/skills/`, which the agentsskills and claudecode targets write, so
 * emitting `.fx/skills/` too would load every skill twice.
 *
 * @see https://fx.sh/docs/capabilities/skills.md
 */
export class FxSkill extends AgentsSkillsSkill {
  static override getSettablePaths(_options: { global?: boolean } = {}): ToolSkillSettablePaths {
    return { relativeDirPath: FX_SKILLS_DIR_PATH };
  }

  protected static override readonly toolTarget = "fx";
}
