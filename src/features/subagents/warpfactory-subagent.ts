import { basename, dirname, extname, join } from "node:path";

import { RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import {
  WARPFACTORY_LEGACY_WORKER_FILE_NAME,
  WARPFACTORY_WORKER_FILE_NAME,
  WARPFACTORY_WORKERS_DIR_PATH,
} from "../../constants/warpfactory-paths.js";
import { AiFileParams, ValidationResult } from "../../types/ai-file.js";
import { formatError } from "../../utils/error.js";
import { fileExists, readFileContent } from "../../utils/file.js";
import {
  parseFrontmatter,
  stringifyFrontmatter,
  validateFrontmatterSchema,
} from "../../utils/frontmatter.js";
import { type Logger, warnWithFallback } from "../../utils/logger.js";
import * as v from "../../utils/valibot.js";
import { RulesyncSubagent, RulesyncSubagentFrontmatter } from "./rulesync-subagent.js";
import {
  parseGeneratedSubagentFrontmatter,
  ToolSubagent,
  ToolSubagentForDeletionParams,
  ToolSubagentFromFileParams,
  ToolSubagentFromRulesyncSubagentParams,
  ToolSubagentSettablePaths,
} from "./tool-subagent.js";

// looseObject preserves unknown keys during parsing.
// A Warp Factories worker file is `workers/<name>/worker.md`: YAML frontmatter
// configuring the worker and the worker's prompt as the Markdown body. Every
// frontmatter field is optional; `description` is free-form prose (null means
// omitted). The other fields of the v1alpha1 worker schema (`workerRole`,
// `model` / `harness`, `runner`, `mcpServers`, `secrets`, `hooks`,
// `spawnableBy`, `extends`, ...) come from the `warpfactory` section of a
// rulesync subagent and are passed through verbatim.
// https://app.warp.dev/api/v1/factory-files/schemas/v1alpha1 (agent.schema.json)
const WarpfactorySubagentFrontmatterSchema = v.looseObject({
  description: v.optional(v.nullable(v.string())),
});

export type WarpfactorySubagentFrontmatter = v.InferOutput<
  typeof WarpfactorySubagentFrontmatterSchema
>;

export type WarpfactorySubagentParams = {
  frontmatter: WarpfactorySubagentFrontmatter;
  body: string;
} & Omit<AiFileParams, "fileContent"> & { fileContent?: string };

/**
 * A Warp Factories worker, `factory/workers/<name>/worker.md`.
 *
 * The worker's name is its directory name — the v1alpha1 worker schema has no
 * `name` field and rejects unknown keys — so the rulesync subagent's file name
 * becomes the directory and `name` is never written. `description` comes from
 * the rulesync frontmatter; every key of the `warpfactory` section is written
 * on top of it as is.
 *
 * @see https://docs.warp.dev/factories/factory-as-code/
 * @see https://github.com/warpdotdev/open-factory-spec/blob/main/docs/workers.md
 */
export class WarpfactorySubagent extends ToolSubagent {
  private readonly frontmatter: WarpfactorySubagentFrontmatter;
  private readonly body: string;

  constructor({ frontmatter, body, fileContent, ...rest }: WarpfactorySubagentParams) {
    if (rest.validate !== false) {
      const result = v.safeParse(WarpfactorySubagentFrontmatterSchema, frontmatter);
      if (!result.success) {
        throw new Error(
          `Invalid frontmatter in ${join(rest.relativeDirPath, rest.relativeFilePath)}: ${formatError(result.error)}`,
        );
      }
    }

    super({
      ...rest,
      fileContent: fileContent ?? stringifyFrontmatter(body, frontmatter),
    });

    this.frontmatter = frontmatter;
    this.body = body;
  }

  static getSettablePaths(_options: { global?: boolean } = {}): ToolSubagentSettablePaths {
    return { relativeDirPath: WARPFACTORY_WORKERS_DIR_PATH };
  }

  getFrontmatter(): WarpfactorySubagentFrontmatter {
    return this.frontmatter;
  }

  getBody(): string {
    return this.body;
  }

  toRulesyncSubagent(): RulesyncSubagent {
    const { description, ...restFields } = this.frontmatter;
    const name = this.getWorkerName();

    const rulesyncFrontmatter: RulesyncSubagentFrontmatter = {
      targets: ["*"] as const,
      name,
      ...(typeof description === "string" && { description }),
      ...(Object.keys(restFields).length > 0 && { warpfactory: restFields }),
    };

    return new RulesyncSubagent({
      outputRoot: ".", // RulesyncSubagent outputRoot is always the project root directory
      frontmatter: rulesyncFrontmatter,
      body: this.body,
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
      relativeFilePath: `${name}.md`,
      validate: true,
    });
  }

  /** The worker's name: the directory holding its `worker.md`. */
  private getWorkerName(): string {
    return basename(dirname(this.getRelativeFilePath()));
  }

  static fromRulesyncSubagent({
    outputRoot = process.cwd(),
    rulesyncSubagent,
    validate = true,
    global = false,
    logger,
  }: ToolSubagentFromRulesyncSubagentParams): ToolSubagent {
    const rulesyncFrontmatter = rulesyncSubagent.getFrontmatter();
    const section = this.getToolSectionForTarget({
      rulesyncSubagent,
      toolTarget: "warpfactory",
      logger,
    });
    if (Object.hasOwn(section, "name")) {
      warnWithFallback(
        logger,
        `Subagent ${rulesyncSubagent.getRelativeFilePath()} sets "warpfactory.name", which Warp ` +
          `Factories does not accept (a worker is named by its directory); it was not written.`,
      );
    }
    const warpfactorySection = this.filterToolSpecificSection(section, ["name"]);

    const rawFrontmatter = {
      ...(rulesyncFrontmatter.description !== undefined &&
        rulesyncFrontmatter.description !== "" && {
          description: rulesyncFrontmatter.description,
        }),
      ...warpfactorySection,
    };

    const frontmatter = parseGeneratedSubagentFrontmatter({
      schema: WarpfactorySubagentFrontmatterSchema,
      frontmatter: rawFrontmatter,
      toolTarget: "warpfactory",
      rulesyncSubagent,
    });

    const body = rulesyncSubagent.getBody();
    const paths = this.getSettablePaths({ global });

    // The rulesync subagent is a flat `<name>.md`; a worker is the directory
    // `<name>/` holding `worker.md`.
    const workerName = basename(
      rulesyncSubagent.getRelativeFilePath(),
      extname(rulesyncSubagent.getRelativeFilePath()),
    );

    return new this({
      outputRoot,
      frontmatter,
      body,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: join(workerName, WARPFACTORY_WORKER_FILE_NAME),
      fileContent: stringifyFrontmatter(body, frontmatter),
      validate,
      global,
    });
  }

  validate(): ValidationResult {
    if (!this.frontmatter) {
      return { success: true, error: null };
    }

    return validateFrontmatterSchema({
      schema: WarpfactorySubagentFrontmatterSchema,
      frontmatter: this.frontmatter,
      relativeDirPath: this.relativeDirPath,
      relativeFilePath: this.relativeFilePath,
    });
  }

  /**
   * Import reads `workers/<name>/agent.md` as well as `worker.md`, which the
   * v1alpha1 schema also accepts. When a directory holds both, `worker.md` is
   * the one generation writes, so it wins and `agent.md` is left out with a
   * warning instead of importing the same worker twice.
   */
  static async isFileOwned({
    outputRoot,
    relativeDirPath,
    relativeFilePath,
    forDeletion,
    logger,
  }: {
    outputRoot: string;
    relativeDirPath: string;
    relativeFilePath: string;
    forDeletion?: boolean;
    logger?: Logger;
  }): Promise<boolean> {
    if (basename(relativeFilePath) !== WARPFACTORY_LEGACY_WORKER_FILE_NAME) return true;
    const workerDir = dirname(relativeFilePath);
    const workerFile = join(outputRoot, relativeDirPath, workerDir, WARPFACTORY_WORKER_FILE_NAME);
    if (!(await fileExists(workerFile))) return true;
    if (!forDeletion) {
      warnWithFallback(
        logger,
        `Warp Factories worker ${join(relativeDirPath, relativeFilePath)} is ignored: ` +
          `${join(relativeDirPath, workerDir, WARPFACTORY_WORKER_FILE_NAME)} in the same directory is imported instead.`,
      );
    }
    return false;
  }

  static isTargetedByRulesyncSubagent(rulesyncSubagent: RulesyncSubagent): boolean {
    return this.isTargetedByRulesyncSubagentDefault({
      rulesyncSubagent,
      toolTarget: "warpfactory",
    });
  }

  static async fromFile({
    outputRoot = process.cwd(),
    relativeFilePath,
    validate = true,
    global = false,
  }: ToolSubagentFromFileParams): Promise<WarpfactorySubagent> {
    const paths = this.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, relativeFilePath);
    const fileContent = await readFileContent(filePath);
    // Every worker field is optional, so a `worker.md` without frontmatter is
    // a worker with only a prompt.
    const { frontmatter, body: content } = parseFrontmatter(fileContent, filePath);

    const result = v.safeParse(WarpfactorySubagentFrontmatterSchema, frontmatter);
    if (!result.success) {
      throw new Error(`Invalid frontmatter in ${filePath}: ${formatError(result.error)}`);
    }

    return new this({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath,
      frontmatter: result.data,
      body: content.trim(),
      fileContent,
      validate,
      global,
    });
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
  }: ToolSubagentForDeletionParams): WarpfactorySubagent {
    return new this({
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      frontmatter: {},
      body: "",
      fileContent: "",
      validate: false,
    });
  }
}
