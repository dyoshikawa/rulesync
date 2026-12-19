import { FREEHAND_SKILLS_DIR_NAME } from "../../constants/freehand-paths.js";
import { getFreehandRelativeDirPath, getFreehandRulesyncOutputRoot } from "../../utils/freehand.js";
import { AgentsSkillsSkill } from "./agentsskills-skill.js";
import { RulesyncSkill, type RulesyncSkillFrontmatterInput } from "./rulesync-skill.js";
import { ToolSkillFromRulesyncSkillParams, ToolSkillSettablePaths } from "./tool-skill.js";

/**
 * Freehand skills are Agent Skills directories holding a `SKILL.md`, so this
 * target reuses {@link AgentsSkillsSkill} with Freehand's user location
 * `~/.freehand/skills/` (or `$FREEHAND_HOME/skills/`). Global scope only: in a
 * trusted project Freehand also reads `.agents/skills/`, which the
 * agentsskills target writes, so emitting `.freehand/skills/` too would only
 * write every skill twice.
 *
 * On top of the standard fields, Freehand (0.1.5 and later) reads
 * `disable-model-invocation`: a skill with `true` is left out of what the model
 * is told and stays a `/name` command for the person. It is written from the
 * root-level rulesync value and read back there.
 *
 * @see https://github.com/microsoft/FreeHand/blob/v0.1.6/docs/usage.md#skills
 * @see https://github.com/microsoft/FreeHand/blob/v0.1.6/src/freehand/session.py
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

  static override fromRulesyncSkill(params: ToolSkillFromRulesyncSkillParams): FreehandSkill {
    const base = super.fromRulesyncSkill(params);
    const disableModelInvocation =
      params.rulesyncSkill.getFrontmatter()["disable-model-invocation"];
    return new FreehandSkill({
      outputRoot: base.getOutputRoot(),
      relativeDirPath: base.getRelativeDirPath(),
      dirName: base.getDirName(),
      frontmatter: {
        ...base.getFrontmatter(),
        ...(disableModelInvocation !== undefined && {
          "disable-model-invocation": disableModelInvocation,
        }),
      },
      body: base.getBody(),
      otherFiles: base.getOtherFiles(),
      validate: params.validate ?? true,
      global: params.global ?? false,
    });
  }

  override toRulesyncSkill(): RulesyncSkill {
    const base = super.toRulesyncSkill();
    const disableModelInvocation = this.getFrontmatter()["disable-model-invocation"];
    if (disableModelInvocation === undefined) {
      return base;
    }
    const frontmatter: RulesyncSkillFrontmatterInput = {
      ...base.getFrontmatter(),
      "disable-model-invocation": disableModelInvocation,
    };
    return new RulesyncSkill({
      outputRoot: base.getOutputRoot(),
      relativeDirPath: base.getRelativeDirPath(),
      dirName: base.getDirName(),
      frontmatter,
      body: base.getBody(),
      otherFiles: base.getOtherFiles(),
      validate: true,
      global: this.global,
    });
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
