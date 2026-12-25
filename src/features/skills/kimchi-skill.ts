import { AGENTSMD_SKILLS_DIR_PATH } from "../../constants/agentsmd-paths.js";
import { KIMCHI_SKILLS_DIR_NAME } from "../../constants/kimchi-paths.js";
import { getKimchiRelativeDirPath, getKimchiRulesyncOutputRoot } from "../../utils/kimchi.js";
import { AgentsSkillsSkill } from "./agentsskills-skill.js";
import { RulesyncSkill, type RulesyncSkillFrontmatterInput } from "./rulesync-skill.js";
import { ToolSkillFromRulesyncSkillParams, ToolSkillSettablePaths } from "./tool-skill.js";

const DISABLE_MODEL_INVOCATION_KEY = "disable-model-invocation";

/**
 * Kimchi skills are Agent Skills directories holding a `SKILL.md`, so this
 * target reuses {@link AgentsSkillsSkill}.
 *
 * In a project they go to the cross-tool `.agents/skills/`, byte for byte what
 * the `agentsskills` target writes there: Kimchi reads that folder as well as
 * its own `.kimchi/skills/`, and a second copy would only show up as a skill
 * conflict at startup. The user folder is `~/.config/kimchi/harness/skills/`,
 * which only Kimchi reads, so there the root-level `disable-model-invocation`
 * is written too (hides a skill from the model and keeps its slash command).
 *
 * @see https://docs.kimchi.dev/docs/coding-skills.md
 */
export class KimchiSkill extends AgentsSkillsSkill {
  static override getSettablePaths({
    global = false,
  }: { global?: boolean } = {}): ToolSkillSettablePaths {
    return {
      relativeDirPath: global
        ? getKimchiRelativeDirPath({ global, relativeDirPath: KIMCHI_SKILLS_DIR_NAME })
        : AGENTSMD_SKILLS_DIR_PATH,
    };
  }

  static override fromRulesyncSkill(params: ToolSkillFromRulesyncSkillParams): AgentsSkillsSkill {
    const base = super.fromRulesyncSkill(params);
    const disableModelInvocation =
      params.rulesyncSkill.getFrontmatter()[DISABLE_MODEL_INVOCATION_KEY];
    if (!params.global || disableModelInvocation === undefined) return base;
    return new KimchiSkill({
      outputRoot: base.getOutputRoot(),
      relativeDirPath: base.getRelativeDirPath(),
      dirName: base.getDirName(),
      frontmatter: {
        ...base.getFrontmatter(),
        [DISABLE_MODEL_INVOCATION_KEY]: disableModelInvocation,
      },
      body: base.getBody(),
      otherFiles: base.getOtherFiles(),
      validate: params.validate ?? true,
      global: true,
    });
  }

  /**
   * The user folder's `disable-model-invocation` goes back to the root level it
   * is generated from, and the imported skill stays under the rulesync home
   * when `KIMCHI_CODING_AGENT_DIR` moves Kimchi's own files.
   */
  protected override toRulesyncSkillWith(
    frontmatter: RulesyncSkillFrontmatterInput,
    { outputRoot = this.outputRoot }: { outputRoot?: string } = {},
  ): RulesyncSkill {
    const disableModelInvocation = this.global
      ? this.getFrontmatter()[DISABLE_MODEL_INVOCATION_KEY]
      : undefined;
    return super.toRulesyncSkillWith(
      {
        ...frontmatter,
        ...(disableModelInvocation !== undefined && {
          [DISABLE_MODEL_INVOCATION_KEY]: disableModelInvocation,
        }),
      },
      {
        outputRoot: getKimchiRulesyncOutputRoot({
          nativeOutputRoot: outputRoot,
          global: this.global,
        }),
      },
    );
  }

  protected static override readonly toolTarget = "kimchi";
}
