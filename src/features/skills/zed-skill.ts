import { join } from "node:path";

import { SKILL_FILE_NAME } from "../../constants/general.js";
import { ZED_SKILLS_DIR_PATH } from "../../constants/zed-paths.js";
import { ValidationResult } from "../../types/ai-dir.js";
import { type Logger } from "../../utils/logger.js";
import * as v from "../../utils/valibot.js";
import { RulesyncSkill, RulesyncSkillFrontmatterInput, SkillFile } from "./rulesync-skill.js";
import {
  collectSkillNameViolations,
  resolveDisableModelInvocation,
  SKILL_DESCRIPTION_MAX_LENGTH,
  warnSkillViolations,
} from "./skills-utils.js";
import {
  ToolSkill,
  ToolSkillForDeletionParams,
  ToolSkillFromDirParams,
  ToolSkillFromRulesyncSkillParams,
  ToolSkillSettablePaths,
} from "./tool-skill.js";

const ZedSkillFrontmatterSchema = v.looseObject({
  name: v.string(),
  description: v.string(),
  "disable-model-invocation": v.optional(v.boolean()),
});

export type ZedSkillFrontmatter = v.InferOutput<typeof ZedSkillFrontmatterSchema>;

// Zed applies the Agent Skills name and description limits (shared through
// `skills-utils.ts`) when it loads a skill. A `name` outside those rules makes
// the skill "fail to load and surface an error in the UI"; a `description`
// past the limit still loads, "but with a warning". Both are reported at
// generate time so the author hears about them before opening Zed. The 50KB
// cap on the catalog as a whole is checked once per run over the generated
// skills (see `ZedSkill.getGenerationWarnings`).
// https://zed.dev/docs/ai/skills
const ZED = "Zed";

/**
 * Zed's catalog budget: the UTF-8 byte length of `name` plus `description`,
 * summed over every skill the agent can invoke on its own (a skill with
 * `disable-model-invocation: true` is not in the catalog). Skills past the
 * budget are dropped from the catalog. `MAX_SKILL_DESCRIPTIONS_SIZE` and
 * `select_catalog_skills` in zed-industries/zed (`crates/agent_skills`,
 * `crates/agent/src/agent.rs`).
 * @see https://zed.dev/docs/ai/skills#limitations
 */
export const ZED_SKILL_CATALOG_BUDGET_BYTES = 50 * 1024;
const ZED_LOAD_FAILURE = "does not load the skill otherwise";

/**
 * Collect the rules Zed enforces on a skill's frontmatter that the loose
 * schema above does not — `name` rules first, then `description`. Returned as
 * warnings rather than thrown: the canonical skill is shared with every other
 * target, so a name Zed rejects must not stop the generate run for the rest.
 */
function collectZedSkillViolations({
  name,
  description,
}: {
  name: string;
  description: string;
}): string[] {
  const violations: string[] = [];

  if (name.length === 0) {
    violations.push("`name` must not be empty; Zed does not load a skill without one");
  } else {
    violations.push(
      ...collectSkillNameViolations({ name, authority: ZED, consequence: ZED_LOAD_FAILURE }),
    );
  }

  if (description.length > SKILL_DESCRIPTION_MAX_LENGTH) {
    violations.push(
      `\`description\` is ${description.length} characters; ${ZED} loads the skill but warns past ${SKILL_DESCRIPTION_MAX_LENGTH}`,
    );
  }

  return violations;
}

export type ZedSkillParams = {
  outputRoot?: string;
  relativeDirPath?: string;
  dirName: string;
  frontmatter: ZedSkillFrontmatter;
  body: string;
  otherFiles?: SkillFile[];
  validate?: boolean;
  global?: boolean;
};

/**
 * Represents a Zed agent skill directory.
 * Skills are stored under .agents/skills/ (project) or ~/.agents/skills/ (global)
 * with SKILL.md files.
 */
export class ZedSkill extends ToolSkill {
  constructor({
    outputRoot = process.cwd(),
    relativeDirPath = ZED_SKILLS_DIR_PATH,
    dirName,
    frontmatter,
    body,
    otherFiles = [],
    validate = true,
    global = false,
  }: ZedSkillParams) {
    super({
      outputRoot,
      relativeDirPath,
      dirName,
      mainFile: {
        name: SKILL_FILE_NAME,
        body,
        frontmatter: { ...frontmatter },
      },
      otherFiles,
      global,
    });

    if (validate) {
      const result = this.validate();
      if (!result.success) {
        throw result.error;
      }
    }
  }

  static getSettablePaths(_options?: { global?: boolean }): ToolSkillSettablePaths {
    // Zed skills use the same relative path for both project and global modes.
    // The actual location differs based on outputRoot:
    // - Project mode: {process.cwd()}/.agents/skills/
    // - Global mode: {getHomeDirectory()}/.agents/skills/
    return {
      relativeDirPath: ZED_SKILLS_DIR_PATH,
    };
  }

  getFrontmatter(): ZedSkillFrontmatter {
    return v.parse(ZedSkillFrontmatterSchema, this.requireMainFileFrontmatter());
  }

  validate(): ValidationResult {
    return this.validateMainFileFrontmatter(ZedSkillFrontmatterSchema);
  }

  toRulesyncSkill(): RulesyncSkill {
    const frontmatter = this.getFrontmatter();
    const zedBlock = {
      ...(frontmatter["disable-model-invocation"] !== undefined && {
        "disable-model-invocation": frontmatter["disable-model-invocation"],
      }),
    };
    const rulesyncFrontmatter: RulesyncSkillFrontmatterInput = {
      name: frontmatter.name,
      description: frontmatter.description,
      targets: ["*"],
      ...(Object.keys(zedBlock).length > 0 && { zed: zedBlock }),
    };

    return this.toRulesyncSkillWith(rulesyncFrontmatter);
  }

  static fromRulesyncSkill({
    outputRoot = process.cwd(),
    rulesyncSkill,
    validate = true,
    global = false,
    logger,
  }: ToolSkillFromRulesyncSkillParams): ZedSkill {
    const settablePaths = ZedSkill.getSettablePaths({ global });
    const rulesyncFrontmatter = rulesyncSkill.getFrontmatter();
    const dirName = rulesyncSkill.getDirName();
    const zedSection = rulesyncFrontmatter.zed;
    const resolvedDisableModelInvocation = resolveDisableModelInvocation({
      rootFrontmatter: rulesyncFrontmatter,
      section: zedSection,
    });

    const zedFrontmatter: ZedSkillFrontmatter = {
      name: rulesyncFrontmatter.name,
      description: rulesyncFrontmatter.description,
      // Spread the section first to carry over any tool-specific keys, then
      // re-apply the resolved `disable-model-invocation` so the root default is
      // honored when the section omits the key.
      ...zedSection,
      ...(resolvedDisableModelInvocation !== undefined && {
        "disable-model-invocation": resolvedDisableModelInvocation,
      }),
    };

    ZedSkill.reportSkillViolations({
      outputRoot,
      relativeDirPath: settablePaths.relativeDirPath,
      dirName,
      frontmatter: zedFrontmatter,
      logger,
    });

    return new ZedSkill({
      outputRoot,
      relativeDirPath: settablePaths.relativeDirPath,
      dirName,
      frontmatter: zedFrontmatter,
      body: rulesyncSkill.getBody(),
      otherFiles: rulesyncSkill.getOtherFiles(),
      validate,
      global,
    });
  }

  /**
   * Warn about every rule Zed enforces on the skill about to be written. The
   * reported path includes `outputRoot` so a global-scope skill points at the
   * file under the home directory rather than a same-named project path.
   */
  static reportSkillViolations({
    outputRoot,
    relativeDirPath,
    dirName,
    frontmatter,
    logger,
  }: {
    outputRoot: string;
    relativeDirPath: string;
    dirName: string;
    frontmatter: ZedSkillFrontmatter;
    logger?: Logger;
  }): void {
    warnSkillViolations({
      skillPath: join(outputRoot, relativeDirPath, dirName, SKILL_FILE_NAME),
      violations: collectZedSkillViolations(frontmatter),
      logger,
    });
  }

  /**
   * Warn when the skills generated for Zed in this run already exceed Zed's
   * catalog budget on their own. Skills installed elsewhere count against the
   * same budget, so staying under it here does not guarantee they all fit.
   */
  static async getGenerationWarnings({
    toolSkills,
  }: {
    outputRoot: string;
    global: boolean;
    logger: Logger;
    toolSkills: readonly ToolSkill[];
  }): Promise<string[]> {
    let catalogBytes = 0;
    for (const toolSkill of toolSkills) {
      if (!(toolSkill instanceof ZedSkill)) {
        continue;
      }
      const frontmatter = toolSkill.getFrontmatter();
      // Hidden skills are not in the catalog, nor are skills Zed fails to load
      // (already reported by `reportSkillViolations`).
      if (
        frontmatter["disable-model-invocation"] === true ||
        frontmatter.name.length === 0 ||
        collectSkillNameViolations({ name: frontmatter.name, authority: ZED }).length > 0
      ) {
        continue;
      }
      catalogBytes +=
        Buffer.byteLength(frontmatter.name, "utf8") +
        Buffer.byteLength(frontmatter.description, "utf8");
    }
    if (catalogBytes <= ZED_SKILL_CATALOG_BUDGET_BYTES) {
      return [];
    }
    const kb = (bytes: number) => `${(bytes / 1024).toFixed(1)}KB`;
    return [
      `The names and descriptions of the skills generated for Zed total ${kb(catalogBytes)}, past Zed's ${kb(ZED_SKILL_CATALOG_BUDGET_BYTES)} catalog budget: Zed drops the skills that do not fit from the agent's catalog. Shorten descriptions, or set \`disable-model-invocation: true\` on skills that only need to run as slash commands. See https://zed.dev/docs/ai/skills#limitations`,
    ];
  }

  protected static override readonly toolTarget = "zed";

  static async fromDir(params: ToolSkillFromDirParams): Promise<ZedSkill> {
    return new ZedSkill(
      await this.loadStandardSkillParams({ params, schema: ZedSkillFrontmatterSchema }),
    );
  }

  static forDeletion(params: ToolSkillForDeletionParams): ZedSkill {
    return new ZedSkill(this.forDeletionParams(params));
  }
}
