import { basename, extname, join } from "node:path";

import { SKILL_FILE_NAME } from "../../constants/general.js";
import {
  KIMI_CODE_SKILLS_DIR_NAME,
  KIMI_CODE_SHARED_SKILLS_DIR_PATH,
  KIMI_CODE_SKILLS_DIR_PATH,
} from "../../constants/kimi-code-paths.js";
import { RULESYNC_SKILLS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import type { ValidationResult } from "../../types/ai-dir.js";
import type { FlattenedCommandNaming } from "../../types/features.js";
import type { ToolTarget } from "../../types/tool-targets.js";
import { formatError } from "../../utils/error.js";
import { getHomeDirectory, readFileContent } from "../../utils/file.js";
import { parseFrontmatterWithYamlRepair } from "../../utils/frontmatter.js";
import {
  getKimiCodeHome,
  getKimiCodeRelativeDirPath,
  getKimiCodeRulesyncOutputRoot,
} from "../../utils/kimi-code.js";
import * as v from "../../utils/valibot.js";
import {
  type OnCommandMatch,
  rulesyncCommandSlugExists,
} from "../commands/command-skill-ownership.js";
import {
  RulesyncSkill,
  type RulesyncSkillFrontmatterInput,
  type SkillFile,
} from "./rulesync-skill.js";
import {
  ToolSkill,
  type ToolSkillForDeletionParams,
  type ToolSkillFromDirParams,
  type ToolSkillFromFlatFileParams,
  type ToolSkillFromRulesyncSkillParams,
  type ToolSkillSettablePaths,
  reportEmptyLoadedDescription,
} from "./tool-skill.js";

const KimiCodeSkillFrontmatterSchema = v.looseObject({
  name: v.string(),
  description: v.string(),
  type: v.optional(v.picklist(["prompt", "inline", "flow"])),
  whenToUse: v.optional(v.string()),
  disableModelInvocation: v.optional(v.boolean()),
  arguments: v.optional(v.union([v.string(), v.array(v.string())])),
});

const KimiCodeFlatSkillFrontmatterSchema = v.looseObject({
  name: v.optional(v.string()),
  description: v.optional(v.string()),
  type: v.optional(v.picklist(["prompt", "inline", "flow"])),
  whenToUse: v.optional(v.string()),
  disableModelInvocation: v.optional(v.boolean()),
  arguments: v.optional(v.union([v.string(), v.array(v.string())])),
});

type KimiCodeSkillFrontmatter = v.InferOutput<typeof KimiCodeSkillFrontmatterSchema>;

type KimiCodeSkillParams = {
  outputRoot?: string;
  relativeDirPath?: string;
  dirName: string;
  frontmatter: KimiCodeSkillFrontmatter;
  body: string;
  otherFiles?: SkillFile[];
  validate?: boolean;
  global?: boolean;
};

function logicalSkillDirName(name: string): string {
  const normalized = name.toLowerCase();
  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(normalized)
    ? normalized
    : `kimi-${encodeURIComponent(normalized)}`;
}

/**
 * Kimi Code Agent Skill.
 *
 * @see https://moonshotai.github.io/kimi-code/en/customization/skills.html
 */
export class KimiCodeSkill extends ToolSkill {
  constructor({
    outputRoot = process.cwd(),
    relativeDirPath = KIMI_CODE_SKILLS_DIR_PATH,
    dirName,
    frontmatter,
    body,
    otherFiles = [],
    validate = true,
    global = false,
  }: KimiCodeSkillParams) {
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
    const customHome = global ? getKimiCodeHome() : undefined;
    return {
      relativeDirPath: getKimiCodeRelativeDirPath({
        global,
        relativeDirPath: KIMI_CODE_SKILLS_DIR_NAME,
      }),
      importOnlySkillRoots: [
        customHome
          ? {
              outputRoot: getHomeDirectory(),
              relativeDirPath: KIMI_CODE_SHARED_SKILLS_DIR_PATH,
            }
          : KIMI_CODE_SHARED_SKILLS_DIR_PATH,
      ],
    };
  }

  getFrontmatter(): KimiCodeSkillFrontmatter {
    return v.parse(KimiCodeSkillFrontmatterSchema, this.requireMainFileFrontmatter());
  }

  override getImportIdentity(): string {
    return this.getFrontmatter().name.toLowerCase();
  }

  validate(): ValidationResult {
    return this.validateMainFileFrontmatter(KimiCodeSkillFrontmatterSchema);
  }

  /**
   * Where the imported `.rulesync/` file is written: the native output root in
   * project scope, or the rulesync home when `KIMI_CODE_HOME` redirects the
   * global profile.
   */
  protected getRulesyncOutputRoot(): string {
    return getKimiCodeRulesyncOutputRoot({
      nativeOutputRoot: this.outputRoot,
      global: this.global,
    });
  }

  toRulesyncSkill(): RulesyncSkill {
    const { name, description, disableModelInvocation, ...kimiCodeFrontmatter } =
      this.getFrontmatter();
    const toolSection = {
      ...kimiCodeFrontmatter,
      ...(disableModelInvocation !== undefined && { disableModelInvocation }),
    };

    const frontmatter: RulesyncSkillFrontmatterInput = {
      name,
      description,
      targets: ["*"],
      ...(disableModelInvocation !== undefined && {
        "disable-model-invocation": disableModelInvocation,
      }),
      ...(Object.keys(toolSection).length > 0 && { "kimi-code": toolSection }),
    };

    return new RulesyncSkill({
      outputRoot: this.getRulesyncOutputRoot(),
      relativeDirPath: RULESYNC_SKILLS_RELATIVE_DIR_PATH,
      dirName: logicalSkillDirName(name),
      frontmatter,
      body: this.getBody(),
      otherFiles: this.getOtherFiles(),
      validate: true,
      global: this.global,
    });
  }

  static fromRulesyncSkill({
    outputRoot = process.cwd(),
    rulesyncSkill,
    validate = true,
    global = false,
  }: ToolSkillFromRulesyncSkillParams): KimiCodeSkill {
    const frontmatter = rulesyncSkill.getFrontmatter();
    const kimiCodeSection = frontmatter["kimi-code"] ?? {};
    const kimiCodeFrontmatter: KimiCodeSkillFrontmatter = {
      name: frontmatter.name,
      description: frontmatter.description,
      ...(frontmatter["disable-model-invocation"] !== undefined && {
        disableModelInvocation: frontmatter["disable-model-invocation"],
      }),
      ...kimiCodeSection,
    };

    return new this({
      outputRoot,
      relativeDirPath: this.getSettablePaths({ global }).relativeDirPath,
      dirName: rulesyncSkill.getDirName(),
      frontmatter: kimiCodeFrontmatter,
      body: rulesyncSkill.getBody(),
      otherFiles: rulesyncSkill.getOtherFiles(),
      validate,
      global,
    });
  }

  protected static override readonly toolTarget: ToolTarget = "kimi-code";

  /**
   * Commands are emitted into the Kimi-specific skills tree as
   * `<slug>/SKILL.md` (see `KimiCodeCommand`), so a directory there matching a
   * current rulesync command slug (of a command that targets `kimi-code`) is
   * owned by the commands feature: it must not be imported as a skill nor
   * deleted as an orphan skill. A command aimed only at other tools never
   * reaches this tree, so it leaves a same-named skill alone. The import-only
   * `.agents/skills/` root never receives Kimi Code commands, so a same-named
   * skill in it stays a skill.
   */
  static async isDirOwned({
    outputRoot,
    relativeDirPath,
    dirName,
    inputRoots,
    global,
    flattenedCommandNaming = "basename",
    onCommandMatch,
  }: {
    outputRoot: string;
    relativeDirPath: string;
    dirName: string;
    inputRoots: readonly string[];
    global: boolean;
    flattenedCommandNaming?: FlattenedCommandNaming;
    onCommandMatch?: OnCommandMatch;
  }): Promise<boolean> {
    if (relativeDirPath !== this.getSettablePaths({ global }).relativeDirPath) {
      return true;
    }
    return !(await rulesyncCommandSlugExists({
      inputRoots,
      skillsDirPath: join(outputRoot, relativeDirPath),
      dirName,
      toolTarget: "kimi-code",
      flattenedCommandNaming,
      onCommandMatch,
    }));
  }

  static async fromDir(params: ToolSkillFromDirParams): Promise<KimiCodeSkill> {
    const loaded = await this.loadSkillDirContent({
      ...params,
      getSettablePaths: (options) => this.getSettablePaths(options),
    });
    const frontmatter = this.parseLoadedFrontmatter({
      schema: KimiCodeSkillFrontmatterSchema,
      loaded,
    });
    return new this({
      ...loaded,
      frontmatter,
      validate: true,
    });
  }

  static async fromFlatFile({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
    global = false,
    onEmptyDescription,
  }: ToolSkillFromFlatFileParams): Promise<KimiCodeSkill> {
    const filePath = join(outputRoot, relativeDirPath, relativeFilePath);
    const fileContent = await readFileContent(filePath);
    const { frontmatter, body } = parseFrontmatterWithYamlRepair(fileContent, filePath);
    const result = v.safeParse(KimiCodeFlatSkillFrontmatterSchema, frontmatter);
    if (!result.success) {
      throw new Error(`Invalid frontmatter in ${filePath}: ${formatError(result.error)}`);
    }
    const fileName = basename(relativeFilePath, extname(relativeFilePath));
    const firstBodyLine = body
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line !== "");
    const normalizedFrontmatter: KimiCodeSkillFrontmatter = {
      ...result.data,
      name: result.data.name ?? fileName,
      description:
        result.data.description ?? firstBodyLine?.slice(0, 240) ?? "No description provided.",
    };
    reportEmptyLoadedDescription({
      skillFilePath: filePath,
      description: normalizedFrontmatter.description,
      onEmptyDescription,
    });

    return new this({
      outputRoot,
      relativeDirPath,
      dirName: fileName,
      frontmatter: normalizedFrontmatter,
      body: body.trim(),
      validate: true,
      global,
    });
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    dirName,
    global = false,
  }: ToolSkillForDeletionParams): KimiCodeSkill {
    return new this({
      outputRoot,
      relativeDirPath: relativeDirPath ?? this.getSettablePaths({ global }).relativeDirPath,
      dirName,
      frontmatter: { name: "", description: "" },
      body: "",
      validate: false,
      global,
    });
  }
}
