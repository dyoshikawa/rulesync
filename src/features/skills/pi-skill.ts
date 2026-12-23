import { join } from "node:path";

import { SKILL_FILE_NAME } from "../../constants/general.js";
import { PI_LAYOUT, type PiLayout } from "../../constants/pi-paths.js";
import { ValidationResult } from "../../types/ai-dir.js";
import { getPiLayoutDir } from "../../utils/omp.js";
import * as v from "../../utils/valibot.js";
import { RulesyncSkill, RulesyncSkillFrontmatterInput, SkillFile } from "./rulesync-skill.js";
import {
  pickStandardSkillFields,
  resolveDisableModelInvocation,
  resolveStandardSkillFields,
  toAllowedToolsArray,
  toAllowedToolsString,
} from "./skills-utils.js";
import {
  ToolSkill,
  ToolSkillForDeletionParams,
  ToolSkillFromDirParams,
  ToolSkillFromRulesyncSkillParams,
  ToolSkillSettablePaths,
} from "./tool-skill.js";

/**
 * Frontmatter schema for Pi Coding Agent skills.
 *
 * Pi follows the Agent Skills standard (SKILL.md with `name` and `description`).
 * Additional fields are preserved via `looseObject` so Pi-specific metadata
 * passes through unchanged.
 */
const PiSkillFrontmatterSchema = v.looseObject({
  name: v.string(),
  description: v.string(),
  // Pi implements the Agent Skills spec, which types this as a space-delimited
  // string; the array form stays accepted for existing rulesync inputs.
  // https://agentskills.io/specification
  "allowed-tools": v.optional(v.union([v.string(), v.array(v.string())])),
  "disable-model-invocation": v.optional(v.boolean()),
  license: v.optional(v.string()),
  // The spec types this as a 1-500 character string; the object form stays
  // accepted for back-compat.
  compatibility: v.optional(v.union([v.string(), v.looseObject({})])),
  metadata: v.optional(v.looseObject({})),
});

export type PiSkillFrontmatter = v.InferOutput<typeof PiSkillFrontmatterSchema>;

export type PiSkillParams = {
  outputRoot?: string;
  relativeDirPath?: string;
  dirName: string;
  frontmatter: PiSkillFrontmatter;
  body: string;
  otherFiles?: SkillFile[];
  validate?: boolean;
  global?: boolean;
};

/**
 * Skill generator for Pi Coding Agent.
 *
 * - Project scope: `.pi/skills/<name>/SKILL.md`
 * - Global scope: `~/.pi/agent/skills/<name>/SKILL.md`
 */
export class PiSkill extends ToolSkill {
  /** Directory layout; Pi forks (oh-my-pi) override it. */
  protected static readonly layout: PiLayout = PI_LAYOUT;

  constructor({
    outputRoot = process.cwd(),
    relativeDirPath,
    dirName,
    frontmatter,
    body,
    otherFiles = [],
    validate = true,
    global = false,
  }: PiSkillParams) {
    const resolvedDirPath =
      relativeDirPath ??
      (new.target as typeof PiSkill).getSettablePaths({ global }).relativeDirPath;

    super({
      outputRoot,
      relativeDirPath: resolvedDirPath,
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

  static getSettablePaths({ global }: { global?: boolean } = {}): ToolSkillSettablePaths {
    return {
      relativeDirPath: join(
        getPiLayoutDir({ layout: this.layout, global: global ?? false }),
        "skills",
      ),
    };
  }

  getFrontmatter(): PiSkillFrontmatter {
    return v.parse(PiSkillFrontmatterSchema, this.requireMainFileFrontmatter());
  }

  validate(): ValidationResult {
    return this.validateMainFileFrontmatter(PiSkillFrontmatterSchema);
  }

  toRulesyncSkill(): RulesyncSkill {
    const frontmatter = this.getFrontmatter();
    const allowedTools = frontmatter["allowed-tools"];
    const allowedToolsArray =
      allowedTools === undefined ? undefined : toAllowedToolsArray(allowedTools);
    const piBlock = {
      // Normalized back to the canonical rulesync array, mirroring
      // `DeepagentsSkill`, so a generate → import round trip is stable.
      ...(allowedToolsArray !== undefined &&
        allowedToolsArray.length > 0 && { "allowed-tools": allowedToolsArray }),
      ...(frontmatter["disable-model-invocation"] !== undefined && {
        "disable-model-invocation": frontmatter["disable-model-invocation"],
      }),
      ...pickStandardSkillFields(frontmatter),
    };
    const rulesyncFrontmatter: RulesyncSkillFrontmatterInput = {
      name: frontmatter.name,
      description: frontmatter.description,
      targets: ["*"],
      ...(Object.keys(piBlock).length > 0 && {
        [(this.constructor as typeof PiSkill).layout.toolTarget]: piBlock,
      }),
    };

    return this.toRulesyncSkillWith(rulesyncFrontmatter);
  }

  static fromRulesyncSkill({
    outputRoot = process.cwd(),
    rulesyncSkill,
    validate = true,
    global = false,
  }: ToolSkillFromRulesyncSkillParams): PiSkill {
    const settablePaths = this.getSettablePaths({ global });
    const rulesyncFrontmatter = rulesyncSkill.getFrontmatter();
    const piSection = rulesyncFrontmatter[this.layout.toolTarget];
    const resolvedDisableModelInvocation = resolveDisableModelInvocation({
      rootFrontmatter: rulesyncFrontmatter,
      section: piSection,
    });

    // Pi implements the Agent Skills spec, which types `allowed-tools` as a
    // space-delimited string, so a canonical rulesync list is joined rather than
    // emitted as a YAML sequence. Mirrors `DeepagentsSkill`.
    const { "allowed-tools": allowedTools, ...piSectionRest } = piSection ?? {};
    const allowedToolsString =
      allowedTools === undefined ? undefined : toAllowedToolsString(allowedTools);
    // The Agent Skills standard fields fall back to the root-level rulesync
    // value when the `pi` section omits them.
    const piFrontmatter: PiSkillFrontmatter = {
      name: rulesyncFrontmatter.name,
      description: rulesyncFrontmatter.description,
      ...(allowedToolsString && { "allowed-tools": allowedToolsString }),
      // Spread the section first to carry over any tool-specific keys, then
      // re-apply the resolved values so the root defaults are honored when the
      // section omits a key. Every resolver already prefers a defined section
      // value, so overriding the spread never discards one.
      ...piSectionRest,
      ...resolveStandardSkillFields({ rootFrontmatter: rulesyncFrontmatter, section: piSection }),
      ...(resolvedDisableModelInvocation !== undefined && {
        "disable-model-invocation": resolvedDisableModelInvocation,
      }),
    };

    return new this({
      outputRoot,
      relativeDirPath: settablePaths.relativeDirPath,
      dirName: rulesyncSkill.getDirName(),
      frontmatter: piFrontmatter,
      body: rulesyncSkill.getBody(),
      otherFiles: rulesyncSkill.getOtherFiles(),
      validate,
      global,
    });
  }

  static isTargetedByRulesyncSkill(rulesyncSkill: RulesyncSkill): boolean {
    const targets = rulesyncSkill.getFrontmatter().targets;
    return targets.includes("*") || targets.includes(this.layout.toolTarget);
  }

  static async fromDir(params: ToolSkillFromDirParams): Promise<PiSkill> {
    return new this(
      await this.loadStandardSkillParams({ params, schema: PiSkillFrontmatterSchema }),
    );
  }

  static forDeletion(params: ToolSkillForDeletionParams): PiSkill {
    return new this(this.forDeletionParams(params));
  }
}
