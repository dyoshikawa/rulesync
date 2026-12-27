import { basename, dirname, extname, join, posix } from "node:path";

import { RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH } from "../../constants/rulesync-paths.js";
import {
  WARPFACTORY_LEGACY_WORKER_FILE_NAME,
  WARPFACTORY_OVERRIDE_PATH_PATTERN,
  WARPFACTORY_WORKER_FILE_NAME,
  WARPFACTORY_WORKERS_DIR_PATH,
} from "../../constants/warpfactory-paths.js";
import { AiFileParams, ValidationResult } from "../../types/ai-file.js";
import { formatError } from "../../utils/error.js";
import { fileExists, readFileContent, toPosixPath } from "../../utils/file.js";
import {
  parseFrontmatter,
  stringifyFrontmatter,
  validateFrontmatterSchema,
} from "../../utils/frontmatter.js";
import { type Logger, warnWithFallback } from "../../utils/logger.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";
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

/**
 * The alias and component name of a direct-import override path
 * (`@<alias>/<name>`, without a file name or extension), or `undefined`.
 */
function parseOverridePath(path: string): { alias: string; name: string } | undefined {
  const groups = WARPFACTORY_OVERRIDE_PATH_PATTERN.exec(toPosixPath(path))?.groups;
  return groups?.alias !== undefined && groups.name !== undefined
    ? { alias: groups.alias, name: groups.name }
    : undefined;
}

/** A path without its last extension: `@acme/reviewer.md` is `@acme/reviewer`. */
const withoutExtension = (path: string): string =>
  path.slice(0, path.length - extname(path).length);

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
 * One nested shape is supported: `@<alias>/<name>.md` is written to
 * `factory/workers/@<alias>/<name>/worker.md`, which overrides a worker
 * imported from the shared source `<alias>` in place.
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
    const workerPath = dirname(this.getRelativeFilePath());
    const isOverride = parseOverridePath(workerPath) !== undefined;

    const rulesyncFrontmatter: RulesyncSubagentFrontmatter = {
      // An override means nothing without the shared worker it extends, so it
      // is kept away from the tools that do read nested subagents.
      targets: isOverride ? (["warpfactory"] as const) : (["*"] as const),
      name,
      ...(typeof description === "string" && { description }),
      ...(Object.keys(restFields).length > 0 && { warpfactory: restFields }),
    };

    return new RulesyncSubagent({
      outputRoot: ".", // RulesyncSubagent outputRoot is always the project root directory
      frontmatter: rulesyncFrontmatter,
      body: this.body,
      relativeDirPath: RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
      relativeFilePath: isOverride ? `${workerPath}.md` : `${name}.md`,
      validate: true,
    });
  }

  /**
   * Whether `generate` writes a nested source path: only the one shape Warp
   * gives a meaning, an override of an imported worker.
   */
  static isSupportedNestedPath(relativeFilePath: string): boolean {
    return (
      extname(relativeFilePath) === ".md" &&
      parseOverridePath(withoutExtension(relativeFilePath)) !== undefined
    );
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

    const sourcePath = rulesyncSubagent.getRelativeFilePath();
    const override = parseOverridePath(withoutExtension(sourcePath));
    // Warp applies an override only when it extends the component its path
    // names, so the path decides.
    const overrideExtends = override && `${override.alias}/${override.name}`;
    if (
      overrideExtends !== undefined &&
      section.extends !== undefined &&
      section.extends !== overrideExtends
    ) {
      warnWithFallback(
        logger,
        `Subagent ${sourcePath} sets "warpfactory.extends" to ${quoteValueForWarning(section.extends)}, but ` +
          `its path makes it the override of ${quoteValueForWarning(overrideExtends)}; the path's value was written.`,
      );
    }

    const rawFrontmatter = {
      ...(rulesyncFrontmatter.description !== undefined &&
        rulesyncFrontmatter.description !== "" && {
          description: rulesyncFrontmatter.description,
        }),
      ...warpfactorySection,
      ...(overrideExtends !== undefined && { extends: overrideExtends }),
    };

    const frontmatter = parseGeneratedSubagentFrontmatter({
      schema: WarpfactorySubagentFrontmatterSchema,
      frontmatter: rawFrontmatter,
      toolTarget: "warpfactory",
      rulesyncSubagent,
    });

    const body = rulesyncSubagent.getBody();
    const paths = this.getSettablePaths({ global });

    // The rulesync subagent is a flat `<name>.md`, or an override's
    // `@<alias>/<name>.md`; a worker is the directory `<name>/` (or
    // `@<alias>/<name>/`) holding `worker.md`.
    const workerDirPath = override
      ? join(`@${override.alias}`, override.name)
      : basename(sourcePath, extname(sourcePath));

    return new this({
      outputRoot,
      frontmatter,
      body,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: join(workerDirPath, WARPFACTORY_WORKER_FILE_NAME),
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
   * warning instead of importing the same worker twice. An override whose
   * directory names Warp does not accept is left out too, since generate would
   * not write it back.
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
    const workerDir = dirname(relativeFilePath);
    if (
      !forDeletion &&
      posix.dirname(toPosixPath(workerDir)) !== "." &&
      parseOverridePath(workerDir) === undefined
    ) {
      warnWithFallback(
        logger,
        `Warp Factories worker ${quoteValueForWarning(toPosixPath(join(relativeDirPath, relativeFilePath)))} ` +
          `is not imported: its directory is not a valid @<alias>/<name> override path.`,
      );
      return false;
    }
    if (basename(relativeFilePath) !== WARPFACTORY_LEGACY_WORKER_FILE_NAME) return true;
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
