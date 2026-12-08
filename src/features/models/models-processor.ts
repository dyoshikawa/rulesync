import { basename, dirname } from "node:path";

import { z } from "zod/mini";

import { RULESYNC_MODELS_RELATIVE_FILE_PATH } from "../../constants/rulesync-paths.js";
import { FeatureProcessor, pickLastRootWithFile } from "../../types/feature-processor.js";
import type { RulesyncFile } from "../../types/rulesync-file.js";
import type { ToolFile } from "../../types/tool-file.js";
import { modelsProcessorToolTargetTuple } from "../../types/tool-target-tuples.js";
import type { ToolTarget } from "../../types/tool-targets.js";
import { formatError } from "../../utils/error.js";
import type { Logger } from "../../utils/logger.js";
import { OpencodeModels } from "./opencode-models.js";
import { Opencodev1Models } from "./opencodev1-models.js";
import { RulesyncModels } from "./rulesync-models.js";
import { ToolModels } from "./tool-models.js";

export type ModelsProcessorToolTarget = (typeof modelsProcessorToolTargetTuple)[number];

export const ModelsProcessorToolTargetSchema = z.enum(modelsProcessorToolTargetTuple);

type ToolModelsFactory = {
  class: typeof OpencodeModels;
};

// Both OpenCode generations read their provider config at project
// (`opencode.json(c)`) and global (`~/.config/opencode/opencode.json(c)`) scope.
export const toolModelsFactories = new Map<ModelsProcessorToolTarget, ToolModelsFactory>([
  ["opencode", { class: OpencodeModels }],
  ["opencodev1", { class: Opencodev1Models }],
]);

export class ModelsProcessor extends FeatureProcessor {
  private readonly toolTarget: ModelsProcessorToolTarget;
  private readonly global: boolean;

  protected override isGlobalScope(): boolean {
    return this.global;
  }

  constructor({
    outputRoot = process.cwd(),
    inputRoots,
    toolTarget,
    global = false,
    dryRun = false,
    logger,
  }: {
    outputRoot?: string;
    inputRoots?: readonly [string, ...string[]] | readonly string[];
    toolTarget: ToolTarget;
    global?: boolean;
    dryRun?: boolean;
    logger: Logger;
  }) {
    super({ outputRoot, inputRoots, dryRun, logger });
    const result = ModelsProcessorToolTargetSchema.safeParse(toolTarget);
    if (!result.success) {
      throw new Error(
        `Invalid tool target for ModelsProcessor: ${toolTarget}. ${formatError(result.error)}`,
      );
    }
    this.toolTarget = result.data;
    this.global = global;
  }

  private getFactory(): ToolModelsFactory {
    const factory = toolModelsFactories.get(this.toolTarget);
    if (!factory) throw new Error(`Unsupported tool target: ${this.toolTarget}`);
    return factory;
  }

  /**
   * The feature is inert without its source file: absence is ordinary. The
   * last input root that carries the file wins the whole file.
   */
  async loadRulesyncFiles(): Promise<RulesyncFile[]> {
    const paths = RulesyncModels.getSettablePaths();
    try {
      const winningRoot = await pickLastRootWithFile({
        inputRoots: this.inputRoots,
        relativePaths: [paths.recommended.relativeFilePath],
        logger: this.logger,
        artifactName: "The models file",
      });
      const sourceTree = winningRoot ?? this.inputRoots[0];
      return [
        await RulesyncModels.fromFile({
          outputRoot: dirname(sourceTree),
          relativeDirPath: basename(sourceTree),
          validate: true,
        }),
      ];
    } catch (error) {
      this.reportRulesyncSourceLoadError({
        message: `Failed to load Rulesync models file (${RULESYNC_MODELS_RELATIVE_FILE_PATH})`,
        error,
      });
      return [];
    }
  }

  async loadToolFiles({
    forDeletion = false,
  }: {
    forDeletion?: boolean;
  } = {}): Promise<ToolFile[]> {
    const factory = this.getFactory();
    const paths = factory.class.getSettablePaths({ global: this.global });

    if (forDeletion) {
      // The OpenCode config is shared with other settings and never deleted.
      const toolModels = factory.class.forDeletion({
        outputRoot: this.outputRoot,
        relativeDirPath: paths.relativeDirPath,
        relativeFilePath: paths.relativeFilePath,
        global: this.global,
      });
      return toolModels.isDeletable() ? [toolModels] : [];
    }

    try {
      const toolModels = await factory.class.fromFile({
        outputRoot: this.outputRoot,
        validate: true,
        global: this.global,
        logger: this.logger,
      });
      return [toolModels];
    } catch (error) {
      this.logger.error(
        `Failed to load models files for tool target: ${this.toolTarget}: ${formatError(error)}`,
      );
      return [];
    }
  }

  async convertRulesyncFilesToToolFiles(rulesyncFiles: RulesyncFile[]): Promise<ToolFile[]> {
    const rulesyncModels = rulesyncFiles.find(
      (file): file is RulesyncModels => file instanceof RulesyncModels,
    );
    if (!rulesyncModels) {
      throw new Error(`No ${RULESYNC_MODELS_RELATIVE_FILE_PATH} found.`);
    }

    return [
      await this.getFactory().class.fromRulesyncModels({
        outputRoot: this.outputRoot,
        rulesyncModels,
        global: this.global,
        logger: this.logger,
      }),
    ];
  }

  async convertToolFilesToRulesyncFiles(toolFiles: ToolFile[]): Promise<RulesyncFile[]> {
    return toolFiles
      .filter((file): file is ToolModels => file instanceof ToolModels)
      .filter((toolModels) => toolModels.hasModelsContent())
      .map((toolModels) => toolModels.toRulesyncModels());
  }

  static getToolTargets(_params: { global?: boolean; importOnly?: boolean } = {}): ToolTarget[] {
    return [...modelsProcessorToolTargetTuple];
  }

  static getFactory(target: ToolTarget): ToolModelsFactory | undefined {
    return toolModelsFactories.get(target as ModelsProcessorToolTarget);
  }
}
