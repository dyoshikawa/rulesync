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
  warnOnEmptyLoadedDescription,
} from "./tool-skill.js";

/** Warp truncates a body-derived skill description to this many code points. */
const WARP_DERIVED_DESCRIPTION_MAX_LENGTH = 512;

/**
 * Mirror Warp's `truncate_skill_description` in `crates/ai/src/skills/parse_skill.rs`:
 * cut to `maxLength` Unicode code points, drop a trailing incomplete sentence
 * (everything after the last `.`, `!`, or `?`), and, when the cut holds no
 * sentence terminator, fall back to the last whitespace word boundary before
 * keeping the raw cut. Only the first `maxLength + 1` code points are walked
 * and both scans are linear, so the helper stays cheap on unbounded input.
 *
 * Whitespace follows JavaScript's `trim()` and `\s`, which count U+FEFF but
 * not U+0085, so it differs slightly from the Unicode `White_Space` property
 * Rust's `trim()` and `char::is_whitespace` use in Warp.
 *
 * @see https://github.com/warpdotdev/warp/blob/abea51cd1e102b363935f1b25ef03d335bc7b36f/crates/ai/src/skills/parse_skill.rs
 */
function truncateWarpDescription({ text, maxLength }: { text: string; maxLength: number }): string {
  const trimmed = text.trim();
  // UTF-16 index just past the first `maxLength` code points, so a surrogate
  // pair is never split.
  let codePoints = 0;
  let cutIndex = 0;
  for (const char of trimmed) {
    if (codePoints === maxLength) break;
    codePoints += 1;
    cutIndex += char.length;
  }
  if (cutIndex === trimmed.length) {
    return trimmed;
  }

  const truncated = trimmed.slice(0, cutIndex);
  const lastTerminator = Math.max(
    truncated.lastIndexOf("."),
    truncated.lastIndexOf("!"),
    truncated.lastIndexOf("?"),
  );
  if (lastTerminator !== -1) {
    return truncated.slice(0, lastTerminator + 1).trim();
  }

  const lastWhitespace = truncated.search(/\s\S*$/);
  return lastWhitespace !== -1 ? truncated.slice(0, lastWhitespace).trim() : truncated;
}

/**
 * The body-derived description for a Warp skill. The truncation mirrors Warp,
 * but the paragraph comes from rulesync's shared `firstNonHeadingParagraph`
 * (also used for Junie), not from Warp's `first_paragraph_from_markdown`.
 * Warp walks the blank-line-separated blocks, drops every line starting with
 * `#` from each, and uses the first block that still has text (so
 * `# Title\n\nIntro` gives `Intro` in both); the shared extractor skips
 * leading ATX headings and ends the paragraph at the next one. So an ATX
 * heading after paragraph text (a `# comment` line in a code fence included)
 * ends the paragraph here, while Warp drops it and reads on
 * (`Intro\n## Usage\nRun it.` gives `Intro` here and `Intro Run it.` in
 * Warp), and a `#`-leading line that is not an ATX heading (`#hashtag`,
 * `####### x`) is kept here but dropped by Warp.
 */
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
 * frontmatter. On import (`WarpSkill.fromDir`), explicit string values are
 * trimmed, while a missing, blank, or non-string `name` falls back to the
 * skill directory name and such a `description` falls back to the first
 * non-heading paragraph of the body, truncated like Warp to 512 code points
 * at a sentence or word boundary (see `deriveWarpDescriptionFromBody`). Extra
 * keys are tolerated (looseObject) because Warp's skill schema may grow over
 * time.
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
    // `fromDir` has already trimmed or filled in `name` and `description` (or
    // skipped the skill), so the defaults below only cover an instance built
    // directly from frontmatter that omits them.
    const rulesyncFrontmatter: RulesyncSkillFrontmatterInput = {
      name: frontmatter.name ?? this.getDirName(),
      description: frontmatter.description ?? "",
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
    // The shared empty-description warning says the skill is imported anyway,
    // which is not true when it is skipped below, so it is emitted only once
    // `fromDir` accepts the skill.
    const loaded = await this.loadSkillDirContent({
      ...params,
      getSettablePaths: WarpSkill.getSettablePaths,
      warnOnEmptyDescription: false,
    });
    const skillFilePath = join(
      loaded.outputRoot,
      loaded.relativeDirPath,
      loaded.dirName,
      SKILL_FILE_NAME,
    );

    // Warp treats `SKILL.md` frontmatter as optional: explicit string `name` and
    // `description` values are trimmed, while missing, blank, or non-string values
    // fall back to the skill's parent directory name and the first non-heading
    // paragraph of the body (truncated like Warp to 512 code points at a sentence
    // or word boundary; the paragraph itself comes from rulesync's shared
    // extractor, see `deriveWarpDescriptionFromBody`). Fill them in before
    // returning so imported skills stay valid in `.rulesync/skills/`, while
    // keeping generate explicit.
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
        // when no paragraph can be derived. Conformant Agent Skills clients
        // skip a skill without one, so the `warp` import does not write an
        // empty description into `.rulesync/skills/` for the next generate to
        // pass on. Throwing here — with `lenientImport` set for `warp` — skips
        // only this skill with a warning instead of aborting the import.
        throw new Error(
          `Cannot import ${skillFilePath}: ` +
            `it has no description and its body has no paragraph to derive one from. ` +
            `Warp keeps such a skill with an empty description, but conformant Agent Skills clients ` +
            `skip a skill without one, so rulesync skips it here rather than import an empty description. ` +
            `Add a description to the frontmatter.`,
        );
      }
      frontmatter = { ...parsedFrontmatter, description: derived };
    }

    const skill = new WarpSkill({
      outputRoot: loaded.outputRoot,
      relativeDirPath: loaded.relativeDirPath,
      dirName: loaded.dirName,
      frontmatter,
      body: loaded.body,
      otherFiles: loaded.otherFiles,
      validate: true,
      global: loaded.global,
    });
    // `fromDir` accepts the skill. Its source file still has an empty
    // description that other clients reading the same tree skip, so report it
    // like every other loader does.
    warnOnEmptyLoadedDescription({ skillFilePath, description: loaded.frontmatter.description });
    return skill;
  }

  static forDeletion(params: ToolSkillForDeletionParams): WarpSkill {
    return new WarpSkill(this.forDeletionParams(params));
  }
}
