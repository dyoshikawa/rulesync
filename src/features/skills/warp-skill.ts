import { join } from "node:path";

import { z } from "zod/mini";

import { AGENTSMD_SKILLS_DIR_PATH } from "../../constants/agentsmd-paths.js";
import { SKILL_FILE_NAME } from "../../constants/general.js";
import { WARP_SKILLS_DIR_PATH } from "../../constants/warp-paths.js";
import { ValidationResult } from "../../types/ai-dir.js";
import { deriveDescriptionFromBody, isMissingText } from "../../utils/markdown-paragraph.js";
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

/** Matches any trailing fragment after the last `.`, `!`, or `?` sentence terminator. */
const TRAILING_INCOMPLETE_SENTENCE = /[^.!?]*$/;

/**
 * Mirror Warp's `truncate_skill_description` in `crates/ai/src/skills/parse_skill.rs`:
 * cut to 512 Unicode scalar values, drop a trailing incomplete sentence, and fall
 * back to the last whitespace word boundary before keeping the raw 512-char cut.
 */
function truncateWarpDescription(description: string, maxLength: number): string {
  const trimmed = description.trim();
  if (trimmed === "") return "";

  const chars = Array.from(trimmed);
  if (chars.length <= maxLength) {
    return trimmed;
  }

  const truncated = chars.slice(0, maxLength).join("");
  const atSentence = truncated.replace(TRAILING_INCOMPLETE_SENTENCE, "").trim();
  if (atSentence !== "") {
    return atSentence;
  }

  for (let i = truncated.length - 1; i >= 0; i -= 1) {
    if (/\s/.test(truncated[i] ?? "")) {
      const atWord = truncated.slice(0, i).trim();
      if (atWord !== "") {
        return atWord;
      }
      break;
    }
  }
  return truncated;
}

function deriveWarpDescriptionFromBody(body: string): string | undefined {
  return deriveDescriptionFromBody({
    body,
    maxLength: WARP_DERIVED_DESCRIPTION_MAX_LENGTH,
    truncate: truncateWarpDescription,
  });
}

function extractNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string" || isMissingText(value)) {
    return undefined;
  }
  return value.trim();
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
 * Each skill is a folder containing a `SKILL.md` (optional YAML frontmatter with
 * `name`/`description`, plus markdown instructions) and optional supporting
 * files. The layout mirrors the Claude Code / OpenCode skill adapters.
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
      name: extractNonEmptyString(frontmatter.name) ?? this.getDirName(),
      description:
        extractNonEmptyString(frontmatter.description) ??
        deriveWarpDescriptionFromBody(this.getBody()) ??
        "",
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

    // Warp treats `SKILL.md` frontmatter as optional: explicit string `name` and
    // `description` values are trimmed, while missing, blank, or non-string values
    // fall back to the skill's parent directory name and the first non-heading
    // paragraph of the body (truncated to 512 characters at a sentence or word
    // boundary). Fill them in before returning so imported skills stay valid in
    // `.rulesync/skills/`, while keeping generate explicit.
    // @see https://docs.warp.dev/agents/capabilities/skills/
    let rawFrontmatter = loaded.frontmatter;
    if (isRecord(rawFrontmatter)) {
      const normalized: Record<string, unknown> = { ...rawFrontmatter };
      normalized.name = extractNonEmptyString(normalized.name) ?? loaded.dirName;
      const explicitDescription = extractNonEmptyString(normalized.description);
      if (explicitDescription === undefined) {
        delete normalized.description;
      } else {
        normalized.description = explicitDescription;
      }
      rawFrontmatter = normalized;
    }

    const parsedFrontmatter = this.parseLoadedFrontmatter({
      schema: WarpSkillFrontmatterSchema,
      loaded: { ...loaded, frontmatter: rawFrontmatter },
    });

    let frontmatter: WarpSkillFrontmatter = parsedFrontmatter;
    if (frontmatter.description === undefined) {
      const derived = deriveWarpDescriptionFromBody(loaded.body);
      if (derived === undefined) {
        // Warp keeps a skill with an empty description (`unwrap_or_default()`)
        // when no paragraph can be derived, whereas rulesync requires a
        // non-empty description. Throwing here — with `lenientImport` set for
        // `warp` — skips only this skill with a warning instead of aborting
        // the import.
        throw new Error(
          `Cannot import ${join(loaded.outputRoot, loaded.relativeDirPath, loaded.dirName, SKILL_FILE_NAME)}: ` +
            `it has no description and its body has no paragraph to derive one from; ` +
            `rulesync requires a non-empty skill description. Add a description to the frontmatter.`,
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
