import { FREEHAND_SKILLS_DIR_NAME } from "../../constants/freehand-paths.js";
import { getFreehandRelativeDirPath, getFreehandRulesyncOutputRoot } from "../../utils/freehand.js";
import { AgentsSkillsSkill } from "./agentsskills-skill.js";
import type { RulesyncSkill, RulesyncSkillFrontmatterInput } from "./rulesync-skill.js";
import { ToolSkillSettablePaths } from "./tool-skill.js";

/**
 * Freehand skills are Agent Skills directories holding a `SKILL.md`, so this
 * target reuses {@link AgentsSkillsSkill} with Freehand's user location
 * `~/.freehand/skills/` (or `$FREEHAND_HOME/skills/`). Global scope only: in a
 * trusted project Freehand also reads `.agents/skills/`, which the
 * agentsskills target writes, so emitting `.freehand/skills/` too would only
 * write every skill twice.
 *
 * @see https://github.com/microsoft/FreeHand/blob/v0.1.6/docs/usage.md#skills
 */
export class FreehandSkill extends AgentsSkillsSkill {
  static override getSettablePaths({
    global = false,
  }: { global?: boolean } = {}): ToolSkillSettablePaths {
    return {
      relativeDirPath: getFreehandRelativeDirPath({
        global,
        relativeDirPath: FREEHAND_SKILLS_DIR_NAME,
      }),
    };
  }

  /**
   * The imported `.rulesync/` skill stays under the rulesync home when
   * `FREEHAND_HOME` redirects Freehand's own files.
   */
  protected override toRulesyncSkillWith(
    frontmatter: RulesyncSkillFrontmatterInput,
    { outputRoot = this.outputRoot }: { outputRoot?: string } = {},
  ): RulesyncSkill {
    return super.toRulesyncSkillWith(frontmatter, {
      outputRoot: getFreehandRulesyncOutputRoot({
        nativeOutputRoot: outputRoot,
        global: this.global,
      }),
    });
  }

  protected static override readonly toolTarget = "freehand";
}
