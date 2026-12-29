import { SKILL_FILE_NAME } from "../../constants/general.js";
import { GROKBUILD_SKILLS_DIR_PATH } from "../../constants/grokbuild-paths.js";
import { ValidationResult } from "../../types/ai-dir.js";
import * as v from "../../utils/valibot.js";
import { RulesyncSkill, RulesyncSkillFrontmatterInput, SkillFile } from "./rulesync-skill.js";
import {
  resolveDisableModelInvocation,
  resolveStandardSkillFields,
  resolveUserInvocable,
  resolveSkillPaths,
} from "./skills-utils.js";
import {
  ToolSkill,
  ToolSkillForDeletionParams,
  ToolSkillFromDirParams,
  ToolSkillFromRulesyncSkillParams,
  ToolSkillSettablePaths,
} from "./tool-skill.js";

const GrokbuildSkillFrontmatterSchema = v.looseObject({
  name: v.string(),
  description: v.string(),
  // Invocation control Grok honours: a skill with `user-invocable: false` is
  // hidden from the skill tool, and `disable-model-invocation: true` stops the
  // model reaching for it on its own. Both are canonical fields other adapters
  // already emit, so dropping them here made the flags silently target-specific.
  // https://docs.x.ai/build/features/skills-plugins-marketplaces
  "user-invocable": v.optional(v.boolean()),
  "disable-model-invocation": v.optional(v.boolean()),
  // Path-gated (conditional) skill: gitignore globs that keep the skill out of
  // the listing until a tool touches a matching file. Grok's parser accepts a
  // YAML list or a comma-separated string, so both shapes pass through as-is.
  // https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-tools/src/implementations/skills/discovery.rs
  paths: v.optional(v.union([v.string(), v.array(v.string())])),
  // The other optional fields Grok's skill parser reads (`when-to-use`, also
  // spelled `when_to_use`; `allowed-tools` as a list or a comma- or
  // space-separated string; `argument-hint`, `model`, `effort`) plus the Agent
  // Skills packaging trio. Grok promotes `metadata.author` and
  // `metadata.short-description` in its UI. Any newer key (e.g. the `origin`
  // telemetry slug) passes through the loose schema untouched.
  // https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/08-skills.md
  "when-to-use": v.optional(v.string()),
  when_to_use: v.optional(v.string()),
  "allowed-tools": v.optional(v.union([v.string(), v.array(v.string())])),
  "argument-hint": v.optional(v.string()),
  model: v.optional(v.string()),
  effort: v.optional(v.string()),
  license: v.optional(v.string()),
  compatibility: v.optional(v.union([v.string(), v.looseObject({})])),
  metadata: v.optional(v.looseObject({})),
});

export type GrokbuildSkillFrontmatter = v.InferOutput<typeof GrokbuildSkillFrontmatterSchema>;

export type GrokbuildSkillParams = {
  outputRoot?: string;
  relativeDirPath?: string;
  dirName: string;
  frontmatter: GrokbuildSkillFrontmatter;
  body: string;
  otherFiles?: SkillFile[];
  validate?: boolean;
  global?: boolean;
};

/**
 * Represents a Grok Build skill directory.
 *
 * Grok Build discovers skills under `./.grok/skills/` (project) and
 * `~/.grok/skills/` (global), each a directory containing a `SKILL.md` with
 * `name`/`description` frontmatter (verified via `grok inspect`). The format is
 * Claude-compatible, so only `name` and `description` are required; every
 * other key round-trips through the `grokbuild` section of the rulesync skill.
 * @see https://docs.x.ai/build/features/skills-plugins-marketplaces
 */
export class GrokbuildSkill extends ToolSkill {
  constructor({
    outputRoot = process.cwd(),
    relativeDirPath = GROKBUILD_SKILLS_DIR_PATH,
    dirName,
    frontmatter,
    body,
    otherFiles = [],
    validate = true,
    global = false,
  }: GrokbuildSkillParams) {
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
  }: {
    global?: boolean;
  } = {}): ToolSkillSettablePaths {
    // Grok Build skills use the same relative path for both project and global
    // modes; the location differs based on outputRoot (./.grok/skills vs
    // ~/.grok/skills).
    //
    // Grok also discovers skills from `~/.agents/skills/` (Agents.md
    // compatibility) and from extra `[skills] paths` entries in
    // `~/.grok/config.toml`. rulesync intentionally emits only the canonical
    // `.grok/skills/` root, matching how the other native-skill tools target a
    // single canonical directory.
    return {
      relativeDirPath: GROKBUILD_SKILLS_DIR_PATH,
    };
  }

  getFrontmatter(): GrokbuildSkillFrontmatter {
    return v.parse(GrokbuildSkillFrontmatterSchema, this.requireMainFileFrontmatter());
  }

  validate(): ValidationResult {
    return this.validateMainFileFrontmatter(GrokbuildSkillFrontmatterSchema);
  }

  toRulesyncSkill(): RulesyncSkill {
    // Everything beyond `name` / `description` goes into the `grokbuild` section,
    // not the root: the root values are shared defaults for every tool that
    // honours the field, so importing one tool's setting there would apply it
    // to Claude Code, Cursor, Zed and the rest. Keys are kept as spelled
    // (`when_to_use` stays `when_to_use`), since Grok reads both spellings.
    const { name, description, ...grokbuildSection } = this.getFrontmatter();
    const rulesyncFrontmatter: RulesyncSkillFrontmatterInput = {
      name,
      description,
      ...(Object.keys(grokbuildSection).length > 0 && { grokbuild: grokbuildSection }),
      targets: ["*"],
    };

    return this.toRulesyncSkillWith(rulesyncFrontmatter);
  }

  static fromRulesyncSkill({
    outputRoot = process.cwd(),
    rulesyncSkill,
    validate = true,
    global = false,
  }: ToolSkillFromRulesyncSkillParams): GrokbuildSkill {
    const rulesyncFrontmatter = rulesyncSkill.getFrontmatter();
    const settablePaths = GrokbuildSkill.getSettablePaths({ global });

    // The `grokbuild` section carries Grok-specific frontmatter verbatim; the
    // canonical name/description always win over a stray same-named key in it.
    const {
      name: _sectionName,
      description: _sectionDescription,
      ...grokbuildSection
    } = rulesyncFrontmatter.grokbuild ?? {};
    // The Agent Skills packaging fields and the two invocation gates fall back
    // to the root-level rulesync value when the section omits them. Every
    // resolver prefers a defined section value, so re-applying the resolved
    // values over the spread never discards one.
    const resolvedUserInvocable = resolveUserInvocable({
      rootFrontmatter: rulesyncFrontmatter,
      section: grokbuildSection,
    });
    const resolvedDisableModelInvocation = resolveDisableModelInvocation({
      rootFrontmatter: rulesyncFrontmatter,
      section: grokbuildSection,
    });
    const paths = resolveSkillPaths({
      rootFrontmatter: rulesyncFrontmatter,
      section: grokbuildSection,
    });

    const grokbuildFrontmatter: GrokbuildSkillFrontmatter = {
      ...grokbuildSection,
      name: rulesyncFrontmatter.name,
      description: rulesyncFrontmatter.description,
      ...resolveStandardSkillFields({
        rootFrontmatter: rulesyncFrontmatter,
        section: grokbuildSection,
      }),
      ...(paths !== undefined && { paths }),
      ...(resolvedUserInvocable !== undefined && { "user-invocable": resolvedUserInvocable }),
      ...(resolvedDisableModelInvocation !== undefined && {
        "disable-model-invocation": resolvedDisableModelInvocation,
      }),
    };

    return new GrokbuildSkill({
      outputRoot,
      relativeDirPath: settablePaths.relativeDirPath,
      dirName: rulesyncSkill.getDirName(),
      frontmatter: grokbuildFrontmatter,
      body: rulesyncSkill.getBody(),
      otherFiles: rulesyncSkill.getOtherFiles(),
      validate,
      global,
    });
  }

  protected static override readonly toolTarget = "grokbuild";

  static async fromDir(params: ToolSkillFromDirParams): Promise<GrokbuildSkill> {
    return new GrokbuildSkill(
      await this.loadStandardSkillParams({ params, schema: GrokbuildSkillFrontmatterSchema }),
    );
  }

  static forDeletion(params: ToolSkillForDeletionParams): GrokbuildSkill {
    return new GrokbuildSkill(this.forDeletionParams(params));
  }
}
