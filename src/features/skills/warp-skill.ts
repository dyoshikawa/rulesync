import { join } from "node:path";

import { z } from "zod/mini";

import { AGENTSMD_SKILLS_DIR_PATH } from "../../constants/agentsmd-paths.js";
import { SKILL_FILE_NAME } from "../../constants/general.js";
import { WARP_SKILLS_DIR_PATH } from "../../constants/warp-paths.js";
import { ValidationResult } from "../../types/ai-dir.js";
import { firstNonHeadingParagraph } from "../../utils/markdown-paragraph.js";
import { truncateText } from "../../utils/truncate.js";
import { isRecord } from "../../utils/type-guards.js";
import { rulesyncCommandSlugExists } from "../commands/command-skill-ownership.js";
import { RulesyncSkill, RulesyncSkillFrontmatterInput, SkillFile } from "./rulesync-skill.js";
import {
  ToolSkill,
  ToolSkillForDeletionParams,
  ToolSkillFromDirParams,
  ToolSkillFromRulesyncSkillParams,
  ToolSkillSettablePaths,
} from "./tool-skill.js";

/** Warp truncates a body-derived skill description to this many characters. */
const WARP_DERIVED_DESCRIPTION_MAX_LENGTH = 512;

function deriveDescriptionFromBody(body: string): string | undefined {
  const paragraph = firstNonHeadingParagraph(body);
  if (paragraph === "") return undefined;
  return truncateText({
    text: paragraph,
    maxLength: WARP_DERIVED_DESCRIPTION_MAX_LENGTH,
    suffix: "",
  });
}

function isMissingText(value: unknown): boolean {
  return (
    value === undefined || value === null || (typeof value === "string" && value.trim() === "")
  );
}

/**
 * Warp Agent Skills allow optional `name` and `description` in the SKILL.md
 * frontmatter. When importing, a missing `name` falls back to the skill
 * directory name and a missing `description` falls back to the first
 * non-heading paragraph of the body (up to 512 characters). Extra keys are
 * tolerated (looseObject) because Warp's skill schema may grow over time.
 *
 * @see https://docs.warp.dev/agents/capabilities/skills/
 */
export const WarpSkillFrontmatterSchema = z.looseObject({
  name: z.optional(z.string()),
  description: z.optional(z.string()),
});

export type WarpSkillFrontmatter = z.infer<typeof WarpSkillFrontmatterSchema>;

export type WarpSkillParams = {
  outputRoot?: string;
  relativeDirPath?: string;
  dirName: string;
  frontmatter: WarpSkillFrontmatter;
  body: string;
  otherFiles?: SkillFile[];
  validate?: boolean;
  global?: boolean;
};

/**
 * Represents a Warp Agent Skill directory.
 *
 * Each skill is a folder containing a `SKILL.md` (YAML frontmatter with the
 * required `name`/`description`, plus markdown instructions) and optional
 * supporting files. The layout mirrors the Claude Code / OpenCode skill
 * adapters.
 */
export class WarpSkill extends ToolSkill {
  constructor({
    outputRoot = process.cwd(),
    relativeDirPath = WARP_SKILLS_DIR_PATH,
    dirName,
    frontmatter,
    body,
    otherFiles = [],
    validate = true,
    global = false,
  }: WarpSkillParams) {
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

  static getSettablePaths({
    global: _global = false,
  }: { global?: boolean } = {}): ToolSkillSettablePaths {
    // Warp reads project skills from `.warp/skills/` and user skills from
    // `~/.warp/skills/`; both share the relative path, with only the output
    // base differing. It also discovers the cross-tool Agent Skills root at
    // `<projectRoot>/.agents/skills/` and `~/.agents/skills/`, which Warp
    // documents as the recommended location. That root is import-only:
    // rulesync never writes there for this target, so a skill another tool put
    // in the shared tree must not become an orphan deletion candidate — least
    // of all under the user's home directory. When the same skill name exists
    // in both roots, the Warp-specific root wins.
    // @see https://docs.warp.dev/agents/capabilities/skills/
    return {
      relativeDirPath: WARP_SKILLS_DIR_PATH,
      importOnlySkillRoots: [AGENTSMD_SKILLS_DIR_PATH],
    };
  }

  getFrontmatter(): WarpSkillFrontmatter {
    const result = WarpSkillFrontmatterSchema.parse(this.requireMainFileFrontmatter());
    return result;
  }

  validate(): ValidationResult {
    return this.validateMainFileFrontmatter(WarpSkillFrontmatterSchema);
  }

  toRulesyncSkill(): RulesyncSkill {
    const frontmatter = this.getFrontmatter();
    const rulesyncFrontmatter: RulesyncSkillFrontmatterInput = {
      name:
        frontmatter.name !== undefined && frontmatter.name.trim() !== ""
          ? frontmatter.name
          : this.getDirName(),
      description:
        frontmatter.description !== undefined && frontmatter.description.trim() !== ""
          ? frontmatter.description
          : (deriveDescriptionFromBody(this.getBody()) ?? ""),
      targets: ["*"],
    };

    return this.toRulesyncSkillWith(rulesyncFrontmatter);
  }

  static fromRulesyncSkill({
    outputRoot = process.cwd(),
    rulesyncSkill,
    validate = true,
    global = false,
  }: ToolSkillFromRulesyncSkillParams): WarpSkill {
    const rulesyncFrontmatter = rulesyncSkill.getFrontmatter();

    const warpFrontmatter: WarpSkillFrontmatter = {
      name: rulesyncFrontmatter.name,
      description: rulesyncFrontmatter.description,
    };

    const settablePaths = WarpSkill.getSettablePaths({ global });

    return new WarpSkill({
      outputRoot,
      relativeDirPath: settablePaths.relativeDirPath,
      dirName: rulesyncSkill.getDirName(),
      frontmatter: warpFrontmatter,
      body: rulesyncSkill.getBody(),
      otherFiles: rulesyncSkill.getOtherFiles(),
      validate,
      global,
    });
  }

  protected static override readonly toolTarget = "warp";

  /**
   * Commands are emitted into the `.warp/skills/` tree as `<slug>/SKILL.md`
   * (see `WarpCommand`), so a directory there matching a current rulesync
   * command slug is owned by the commands feature: it must not be imported as
   * a skill nor deleted as an orphan skill. The import-only `.agents/skills/`
   * root never receives Warp commands, so a same-named skill in it stays a
   * skill (Antigravity commands emitted there are handled by the processor).
   */
  static async isDirOwned({
    relativeDirPath,
    dirName,
    inputRoots,
  }: {
    outputRoot: string;
    relativeDirPath: string;
    dirName: string;
    inputRoots: readonly string[];
  }): Promise<boolean> {
    if (relativeDirPath !== WARP_SKILLS_DIR_PATH) {
      return true;
    }
    return !(await rulesyncCommandSlugExists({ inputRoots, dirName }));
  }

  static async fromDir(params: ToolSkillFromDirParams): Promise<WarpSkill> {
    const loaded = await this.loadSkillDirContent({
      ...params,
      getSettablePaths: WarpSkill.getSettablePaths,
    });

    // Warp treats `SKILL.md` frontmatter as optional: a missing `name` falls
    // back to the skill's parent directory name, and a missing `description`
    // falls back to the first non-heading paragraph of the body (up to 512
    // characters). Fill them in before returning so imported skills stay valid
    // in `.rulesync/skills/`, while keeping generate explicit.
    // @see https://docs.warp.dev/agents/capabilities/skills/
    let rawFrontmatter = loaded.frontmatter;
    if (isRecord(rawFrontmatter)) {
      const normalized: Record<string, unknown> = { ...rawFrontmatter };
      if (isMissingText(normalized.name)) {
        normalized.name = loaded.dirName;
      }
      if (isMissingText(normalized.description)) {
        delete normalized.description;
      }
      rawFrontmatter = normalized;
    }

    const parsedFrontmatter = this.parseLoadedFrontmatter({
      schema: WarpSkillFrontmatterSchema,
      loaded: { ...loaded, frontmatter: rawFrontmatter },
    });

    let frontmatter: WarpSkillFrontmatter = parsedFrontmatter;
    if (frontmatter.description === undefined) {
      const derived = deriveDescriptionFromBody(loaded.body);
      if (derived === undefined) {
        // Warp drops a skill with no description and no derivable body
        // paragraph. Throwing here — with `lenientImport` set for `warp` —
        // skips only this skill with a warning instead of aborting the import.
        throw new Error(
          `Cannot import ${join(loaded.outputRoot, loaded.relativeDirPath, loaded.dirName, SKILL_FILE_NAME)}: ` +
            `it has no description and its body has no paragraph to derive one from, so Warp ` +
            `cannot load it either. Add a description to the frontmatter.`,
        );
      }
      frontmatter = { ...parsedFrontmatter, description: derived };
    }

    return new WarpSkill({
      outputRoot: loaded.outputRoot,
      relativeDirPath: loaded.relativeDirPath,
      dirName: loaded.dirName,
      frontmatter,
      body: loaded.body,
      otherFiles: loaded.otherFiles,
      validate: true,
      global: loaded.global,
    });
  }

  static forDeletion(params: ToolSkillForDeletionParams): WarpSkill {
    return new WarpSkill(this.forDeletionParams(params));
  }
}
