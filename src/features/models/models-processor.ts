import { basename, dirname } from "node:path";

import { RULESYNC_MODELS_RELATIVE_FILE_PATH } from "../../constants/rulesync-paths.js";
import { FeatureProcessor, pickLastRootWithFile } from "../../types/feature-processor.js";
import type { RulesyncFile } from "../../types/rulesync-file.js";
import type { ToolFile } from "../../types/tool-file.js";
import { modelsProcessorToolTargetTuple } from "../../types/tool-target-tuples.js";
import type { ToolTarget } from "../../types/tool-targets.js";
import { formatError } from "../../utils/error.js";
import type { Logger } from "../../utils/logger.js";
import { reportToolLoadError } from "../../utils/tool-load-failure.js";
import * as v from "../../utils/valibot.js";
import { FactorydroidModels } from "./factorydroid-models.js";
import { GooseModels } from "./goose-models.js";
import { HermesagentModels } from "./hermesagent-models.js";
import { JunieModels } from "./junie-models.js";
import { OpencodeModels, warnIgnoredOpencodeDiscovery } from "./opencode-models.js";
import { Opencodev1Models } from "./opencodev1-models.js";
import { PiModels } from "./pi-models.js";
import { QwencodeModels } from "./qwencode-models.js";
import { RulesyncModels } from "./rulesync-models.js";
import {
  ToolModels,
  type ToolModelsForDeletionParams,
  type ToolModelsFromFileParams,
  type ToolModelsFromRulesyncModelsParams,
  type ToolModelsSettablePaths,
} from "./tool-models.js";

export type ModelsProcessorToolTarget = (typeof modelsProcessorToolTargetTuple)[number];

export const ModelsProcessorToolTargetSchema = v.picklist(modelsProcessorToolTargetTuple);

type ToolModelsFactory = {
  class: {
    getSettablePaths(options?: { global?: boolean }): ToolModelsSettablePaths;
    fromFile(params: ToolModelsFromFileParams): Promise<ToolModels>;
    forDeletion(params: ToolModelsForDeletionParams): ToolModels;
    fromRulesyncModels(
      params: ToolModelsFromRulesyncModelsParams,
    ): ToolModels | Promise<ToolModels>;
    /**
     * Extra files this tool's models config lives in beyond its own settable
     * path, e.g. Pi's default model, which belongs to its settings file
     * rather than to `models.json`.
     */
    getAuxiliaryFiles?(params: {
      outputRoot?: string;
      global?: boolean;
      rulesyncModels: RulesyncModels;
      logger?: Logger;
    }): ToolFile[] | Promise<ToolFile[]>;
  };
  meta: {
    supportsProject: boolean;
    supportsGlobal: boolean;
  };
};

export const toolModelsFactories = new Map<ModelsProcessorToolTarget, ToolModelsFactory>([
  // Factory Droid reads `customModels` from `.factory/settings.json` and
  // `~/.factory/settings.json`, merged by entry ID.
  [
    "factorydroid",
    { class: FactorydroidModels, meta: { supportsProject: true, supportsGlobal: true } },
  ],
  // Goose reads custom providers from `~/.config/goose/custom_providers/` and
  // its active model from `~/.config/goose/config.yaml` only.
  ["goose", { class: GooseModels, meta: { supportsProject: false, supportsGlobal: true } }],
  // Hermes Agent reads providers and the default model from its profile's
  // `config.yaml` (`~/.hermes/config.yaml`) only.
  [
    "hermesagent",
    { class: HermesagentModels, meta: { supportsProject: false, supportsGlobal: true } },
  ],
  // Junie reads custom model profiles from `.junie/models/` (trusted project)
  // and `~/.junie/models/`, and its default `model` from the `config.json`
  // beside each.
  ["junie", { class: JunieModels, meta: { supportsProject: true, supportsGlobal: true } }],
  // Both OpenCode generations read their provider config at project
  // (`opencode.json(c)`) and global (`~/.config/opencode/opencode.json(c)`) scope.
  ["opencode", { class: OpencodeModels, meta: { supportsProject: true, supportsGlobal: true } }],
  [
    "opencodev1",
    { class: Opencodev1Models, meta: { supportsProject: true, supportsGlobal: true } },
  ],
  // Pi reads custom providers from `~/.pi/agent/models.json` only.
  ["pi", { class: PiModels, meta: { supportsProject: false, supportsGlobal: true } }],
  // Qwen Code reads `modelProviders` from `.qwen/settings.json` and
  // `~/.qwen/settings.json` (project settings override user settings).
  ["qwencode", { class: QwencodeModels, meta: { supportsProject: true, supportsGlobal: true } }],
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
    const result = v.safeParse(ModelsProcessorToolTargetSchema, toolTarget);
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
      // Every models file is shared with other settings and never deleted.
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
      reportToolLoadError({
        logger: this.logger,
        message: `Failed to load models files for tool target: ${this.toolTarget}`,
        reason: formatError(error),
      });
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

    // `discovery` is OpenCode 2.x-only and read from the `opencode` block;
    // a provider this target gets with one anywhere else is reported here.
    warnIgnoredOpencodeDiscovery({
      config: rulesyncModels.getJson(),
      toolTarget: this.toolTarget,
      logger: this.logger,
    });

    const factory = this.getFactory();
    const toolModels = await factory.class.fromRulesyncModels({
      outputRoot: this.outputRoot,
      rulesyncModels,
      global: this.global,
      logger: this.logger,
    });
    const auxiliaryFiles = await factory.class.getAuxiliaryFiles?.({
      outputRoot: this.outputRoot,
      global: this.global,
      rulesyncModels,
      logger: this.logger,
    });
    return [toolModels, ...(auxiliaryFiles ?? [])];
  }

  async convertToolFilesToRulesyncFiles(toolFiles: ToolFile[]): Promise<RulesyncFile[]> {
    return toolFiles
      .filter((file): file is ToolModels => file instanceof ToolModels)
      .filter((toolModels) => toolModels.hasModelsContent())
      .map((toolModels) => toolModels.toRulesyncModels());
  }

  static getToolTargets({
    global = false,
  }: { global?: boolean; importOnly?: boolean } = {}): ToolTarget[] {
    return modelsProcessorToolTargetTuple.filter((target) => {
      const meta = toolModelsFactories.get(target)?.meta;
      return global ? meta?.supportsGlobal : meta?.supportsProject;
    });
  }

  static getFactory(target: ToolTarget): ToolModelsFactory | undefined {
    return toolModelsFactories.get(target as ModelsProcessorToolTarget);
  }
}
