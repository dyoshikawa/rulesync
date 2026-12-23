import { join } from "node:path";

import { AGENTSMD_SKILLS_DIR_PATH } from "../../constants/agentsmd-paths.js";
import {
  AMP_GLOBAL_DIR,
  AMP_SKILLS_GLOBAL_DIR,
  AMP_SKILLS_NATIVE_GLOBAL_DIR,
  AMP_SKILLS_PROJECT_DIR,
} from "../../constants/amp-paths.js";
import { SKILL_FILE_NAME } from "../../constants/general.js";
import { ValidationResult } from "../../types/ai-dir.js";
import { formatError } from "../../utils/error.js";
import type { Logger } from "../../utils/logger.js";
import * as v from "../../utils/valibot.js";
import { parseAmpSettings, resolveAmpSettingsFile } from "../shared/amp-settings.js";
import { RulesyncSkill, RulesyncSkillFrontmatterInput, SkillFile } from "./rulesync-skill.js";
import {
  ToolSkill,
  ToolSkillForDeletionParams,
  ToolSkillFromDirParams,
  ToolSkillFromRulesyncSkillParams,
  ToolSkillSettablePaths,
} from "./tool-skill.js";

const AmpSkillFrontmatterSchema = v.looseObject({
  name: v.string(),
  description: v.string(),
});

/**
 * Amp setting that makes it skip `~/.config/agents/skills/` and
 * `~/.agents/skills/`. https://ampcode.com/docs/cli/settings
 */
const AMP_DISABLE_GLOBAL_AGENTS_SKILLS_KEY = "amp.skills.disableGlobalAgentsSkills";

export type AmpSkillFrontmatter = v.InferOutput<typeof AmpSkillFrontmatterSchema>;

export type AmpSkillParams = {
  outputRoot?: string;
  relativeDirPath?: string;
  dirName: string;
  frontmatter: AmpSkillFrontmatter;
  body: string;
  otherFiles?: SkillFile[];
  validate?: boolean;
  global?: boolean;
};

/**
 * Represents an Amp Agent Skill directory.
 *
 * Amp natively reads Agent Skills following the open standard: a directory with a
 * `SKILL.md` carrying `name`/`description` frontmatter, scoped to the project
 * (`.agents/skills/`) and user-wide (`~/.config/agents/skills/`). Global import
 * also reads `~/.agents/skills/` and `~/.config/amp/skills/`, in that order,
 * without managing either discovery root on generation or deletion. When the
 * Amp user settings set `amp.skills.disableGlobalAgentsSkills`, global skills
 * go to `~/.config/amp/skills/` instead (see {@link AmpSkill.resolveSettablePaths}).
 * @see https://ampcode.com/docs/customize/skills
 */
export class AmpSkill extends ToolSkill {
  constructor({
    outputRoot = process.cwd(),
    relativeDirPath = AMP_SKILLS_PROJECT_DIR,
    dirName,
    frontmatter,
    body,
    otherFiles = [],
    validate = true,
    global = false,
  }: AmpSkillParams) {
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

  static getSettablePaths({ global = false }: { global?: boolean } = {}): ToolSkillSettablePaths {
    return {
      relativeDirPath: global ? AMP_SKILLS_GLOBAL_DIR : AMP_SKILLS_PROJECT_DIR,
      // Amp reads these after the shared .config/agents root. Discover them
      // without taking ownership of their contents on generate --delete.
      ...(global && {
        importOnlySkillRoots: [AGENTSMD_SKILLS_DIR_PATH, AMP_SKILLS_NATIVE_GLOBAL_DIR],
      }),
    };
  }

  /**
   * Global skills follow the user's Amp settings. When
   * `~/.config/amp/settings.json(c)` sets `amp.skills.disableGlobalAgentsSkills`
   * to `true`, Amp skips `~/.config/agents/skills/` and `~/.agents/skills/`
   * and reads only `~/.config/amp/skills/` (plus `amp.skills.path`), so that
   * Amp-only root becomes the output, import and `--delete` root, and the two
   * skipped roots are left alone: the setting exists for when another tool
   * owns `~/.config/agents/`. Only the user settings file is checked: a
   * workspace `.amp/settings.json(c)` depends on where Amp is started, which
   * global generation cannot know. Project mode is unaffected.
   * @see https://ampcode.com/docs/cli/settings
   */
  static async resolveSettablePaths({
    outputRoot,
    global,
    logger,
  }: {
    outputRoot: string;
    global: boolean;
    logger: Logger;
  }): Promise<ToolSkillSettablePaths> {
    const settingsFilePath = global
      ? await AmpSkill.readDisableGlobalAgentsSkills({ outputRoot, logger })
      : null;
    if (settingsFilePath !== null) {
      // Said once per processor (it caches the resolution) and at info
      // level, because the root `--delete` sweeps moves with it.
      logger.info(
        `Using ~/${AMP_SKILLS_NATIVE_GLOBAL_DIR}/ for global Amp skills: ` +
          `'${AMP_DISABLE_GLOBAL_AGENTS_SKILLS_KEY}' is true in ~/${join(AMP_GLOBAL_DIR, settingsFilePath)}.`,
      );
      return { relativeDirPath: AMP_SKILLS_NATIVE_GLOBAL_DIR };
    }
    return AmpSkill.getSettablePaths({ global });
  }

  /**
   * The user settings file's path (relative to the Amp global directory) when
   * it sets `amp.skills.disableGlobalAgentsSkills` to `true`, otherwise
   * `null`. A file that cannot be read or parsed counts as not setting it,
   * so a broken settings file never blocks generate, import or `--delete`.
   */
  private static async readDisableGlobalAgentsSkills({
    outputRoot,
    logger,
  }: {
    outputRoot: string;
    logger: Logger;
  }): Promise<string | null> {
    let resolved: Awaited<ReturnType<typeof resolveAmpSettingsFile>>;
    try {
      resolved = await resolveAmpSettingsFile(join(outputRoot, AMP_GLOBAL_DIR));
    } catch (error) {
      logger.debug(`Skipping the Amp skills settings check: ${formatError(error)}`);
      return null;
    }
    const { fileContent, relativeFilePath } = resolved;
    if (fileContent === null) {
      return null;
    }
    let settings: Record<string, unknown>;
    try {
      settings = parseAmpSettings({ fileContent });
    } catch (error) {
      logger.debug(
        `Skipping the Amp skills settings check for ${join(AMP_GLOBAL_DIR, relativeFilePath)}: ${formatError(error)}`,
      );
      return null;
    }
    return settings[AMP_DISABLE_GLOBAL_AGENTS_SKILLS_KEY] === true ? relativeFilePath : null;
  }

  getFrontmatter(): AmpSkillFrontmatter {
    return v.parse(AmpSkillFrontmatterSchema, this.requireMainFileFrontmatter());
  }

  validate(): ValidationResult {
    return this.validateMainFileFrontmatter(AmpSkillFrontmatterSchema);
  }

  toRulesyncSkill(): RulesyncSkill {
    const frontmatter = this.getFrontmatter();
    // `name` and `description` have canonical homes; any other key a
    // hand-written SKILL.md carries rides the tool-scoped `amp` section so it
    // survives the round-trip instead of being erased on the next generate.
    const { name, description, ...ampSection } = frontmatter;
    const rulesyncFrontmatter: RulesyncSkillFrontmatterInput = {
      name,
      description,
      targets: ["*"],
      ...(Object.keys(ampSection).length > 0 && { amp: ampSection }),
    };

    return this.toRulesyncSkillWith(rulesyncFrontmatter);
  }

  static fromRulesyncSkill({
    outputRoot = process.cwd(),
    rulesyncSkill,
    validate = true,
    global = false,
    relativeDirPath = AmpSkill.getSettablePaths({ global }).relativeDirPath,
  }: ToolSkillFromRulesyncSkillParams): AmpSkill {
    const rulesyncFrontmatter = rulesyncSkill.getFrontmatter();

    const ampFrontmatter: AmpSkillFrontmatter = {
      // The section is written first so the canonical `name`/`description`
      // still own their keys.
      ...rulesyncFrontmatter.amp,
      name: rulesyncFrontmatter.name,
      description: rulesyncFrontmatter.description,
    };

    return new AmpSkill({
      outputRoot,
      relativeDirPath,
      dirName: rulesyncSkill.getDirName(),
      frontmatter: ampFrontmatter,
      body: rulesyncSkill.getBody(),
      otherFiles: rulesyncSkill.getOtherFiles(),
      validate,
      global,
    });
  }

  protected static override readonly toolTarget = "amp";

  static async fromDir(params: ToolSkillFromDirParams): Promise<AmpSkill> {
    return new AmpSkill(
      await this.loadStandardSkillParams({ params, schema: AmpSkillFrontmatterSchema }),
    );
  }

  static forDeletion(params: ToolSkillForDeletionParams): AmpSkill {
    return new AmpSkill(this.forDeletionParams(params));
  }
}
