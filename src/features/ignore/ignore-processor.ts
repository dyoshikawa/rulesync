import { basename, dirname } from "node:path";

import { RULESYNC_AIIGNORE_RELATIVE_FILE_PATH } from "../../constants/rulesync-paths.js";
import { FeatureProcessor, pickLastRootWithFile } from "../../types/feature-processor.js";
import type { FeatureOptions } from "../../types/features.js";
import { RulesyncFile } from "../../types/rulesync-file.js";
import { ToolFile } from "../../types/tool-file.js";
import { ignoreProcessorToolTargetTuple } from "../../types/tool-target-tuples.js";
import { ToolTarget } from "../../types/tool-targets.js";
import { formatError } from "../../utils/error.js";
import { isFileNotFoundError } from "../../utils/file.js";
import type { Logger } from "../../utils/logger.js";
import { getRulesyncSourceCandidates } from "../../utils/rulesync-source-path.js";
import { reportToolLoadError } from "../../utils/tool-load-failure.js";
import * as v from "../../utils/valibot.js";
import { AiassistantIgnore } from "./aiassistant-ignore.js";
import { AndroidstudioIgnore } from "./androidstudio-ignore.js";
import { AntigravityCliIgnore } from "./antigravity-cli-ignore.js";
import { AugmentcodeIgnore } from "./augmentcode-ignore.js";
import { BobIgnore } from "./bob-ignore.js";
import { ClaudecodeIgnore } from "./claudecode-ignore.js";
import { ClineIgnore } from "./cline-ignore.js";
import { CodebuffIgnore } from "./codebuff-ignore.js";
import { ContinueIgnore } from "./continue-ignore.js";
import { CrushIgnore } from "./crush-ignore.js";
import { CursorIgnore } from "./cursor-ignore.js";
import { DevinIgnore } from "./devin-ignore.js";
import { GrokbuildIgnore } from "./grokbuild-ignore.js";
import { HermesagentIgnore } from "./hermesagent-ignore.js";
import { JunieIgnore } from "./junie-ignore.js";
import { KiloIgnore } from "./kilo-ignore.js";
import { KiroCliIgnore } from "./kiro-cli-ignore.js";
import { KiroIgnore } from "./kiro-ignore.js";
import { LettacodeIgnore } from "./lettacode-ignore.js";
import { QoderIgnore } from "./qoder-ignore.js";
import { QwencodeIgnore } from "./qwencode-ignore.js";
import { ReasonixIgnore } from "./reasonix-ignore.js";
import { RooIgnore } from "./roo-ignore.js";
import { RulesyncIgnore } from "./rulesync-ignore.js";
import { TabnineIgnore } from "./tabnine-ignore.js";
import { TaktIgnore } from "./takt-ignore.js";
import {
  ToolIgnore,
  ToolIgnoreForDeletionParams,
  ToolIgnoreFromFileParams,
  ToolIgnoreFromRulesyncIgnoreParams,
  ToolIgnoreSettablePaths,
  ToolIgnoreSettablePathsParams,
} from "./tool-ignore.js";
import { TraeIgnore } from "./trae-ignore.js";
import { VibeIgnore } from "./vibe-ignore.js";
import { WarpIgnore } from "./warp-ignore.js";
import { ZedIgnore } from "./zed-ignore.js";

export type IgnoreProcessorToolTarget = (typeof ignoreProcessorToolTargetTuple)[number];

export const IgnoreProcessorToolTargetSchema = v.picklist(ignoreProcessorToolTargetTuple);

type ToolIgnoreFactory = {
  class: {
    fromRulesyncIgnore(
      params: ToolIgnoreFromRulesyncIgnoreParams,
    ): ToolIgnore | Promise<ToolIgnore>;
    fromFile(params: ToolIgnoreFromFileParams): Promise<ToolIgnore>;
    forDeletion(params: ToolIgnoreForDeletionParams): ToolIgnore;
    getSettablePaths(params?: ToolIgnoreSettablePathsParams): ToolIgnoreSettablePaths;
    getAuxiliaryFiles?(params: {
      toolIgnore: ToolIgnore;
      outputRoot?: string;
    }): Promise<ToolFile[]> | ToolFile[];
    canDeleteAuxiliaryFiles?(params: { outputRoot: string }): Promise<boolean> | boolean;
  };
};

export const toolIgnoreFactories = new Map<IgnoreProcessorToolTarget, ToolIgnoreFactory>([
  ["aiassistant", { class: AiassistantIgnore }],
  // Gemini in Android Studio reads `.aiexclude` (gitignore syntax); project only.
  // https://developer.android.com/studio/gemini/aiexclude
  ["androidstudio", { class: AndroidstudioIgnore }],
  ["antigravity-cli", { class: AntigravityCliIgnore }],
  ["augmentcode", { class: AugmentcodeIgnore }],
  ["bob", { class: BobIgnore }],
  ["claudecode", { class: ClaudecodeIgnore }],
  ["claudecode-legacy", { class: ClaudecodeIgnore }],
  ["cline", { class: ClineIgnore }],
  // Codebuff (Freebuff) reads `.codebuffignore` from the project only.
  ["codebuff", { class: CodebuffIgnore }],
  ["continue", { class: ContinueIgnore }],
  ["crush", { class: CrushIgnore }],
  ["cursor", { class: CursorIgnore }],
  // Grok Build has no ignore file; the deny list goes into a sandbox profile.
  ["grokbuild", { class: GrokbuildIgnore }],
  ["hermesagent", { class: HermesagentIgnore }],
  ["junie", { class: JunieIgnore }],
  ["kilo", { class: KiloIgnore }],
  ["kiro", { class: KiroIgnore }],
  ["kiro-cli", { class: KiroCliIgnore }],
  ["kiro-ide", { class: KiroIgnore }],
  // Letta Code reads `.letta/.lettaignore` from the project only.
  ["lettacode", { class: LettacodeIgnore }],
  ["qoder", { class: QoderIgnore }],
  ["qwencode", { class: QwencodeIgnore }],
  ["reasonix", { class: ReasonixIgnore }],
  ["roo", { class: RooIgnore }],
  // Zoo Code keeps Roo's `.rooignore`; the class is shared (mirrors kiro-ide).
  ["zoocode", { class: RooIgnore }],
  ["devin", { class: DevinIgnore }],
  ["tabnine", { class: TabnineIgnore }],
  // Takt has no ignore file; the patterns become Claude `Read(...)` denies in
  // `.takt/config.yaml` (`provider_options.claude.permissions.deny`).
  ["takt", { class: TaktIgnore }],
  // Trae reads `.trae/.ignore` from the project only.
  ["trae", { class: TraeIgnore }],
  ["vibe", { class: VibeIgnore }],
  ["warp", { class: WarpIgnore }],
  ["zed", { class: ZedIgnore }],
]);

const ignoreProcessorToolTargets: ToolTarget[] = [...toolIgnoreFactories.keys()];
const ignoreProcessorGlobalToolTargets: ToolTarget[] = [
  "continue",
  "devin",
  "grokbuild",
  // Kilo's global ignore file is the legacy `~/.kilocode/.kilocodeignore`.
  "kilo",
  "kiro",
  // Kiro CLI reads the global `~/.kiro/settings/kiroignore` too (Kiro's
  // capability matrix lists only CLI V3); the file is shared with `kiro-ide`.
  // https://kiro.dev/docs/kiroignore/
  "kiro-cli",
  "kiro-ide",
  "reasonix",
  "zed",
];

type GetFactory = (target: IgnoreProcessorToolTarget) => ToolIgnoreFactory;

const defaultGetFactory: GetFactory = (target) => {
  const factory = toolIgnoreFactories.get(target);
  if (!factory) {
    throw new Error(`Unsupported tool target: ${target}`);
  }
  return factory;
};

export class IgnoreProcessor extends FeatureProcessor {
  private readonly toolTarget: IgnoreProcessorToolTarget;
  private readonly getFactory: GetFactory;
  private readonly featureOptions: FeatureOptions | undefined;
  private readonly global: boolean;

  protected override isGlobalScope(): boolean {
    return this.global;
  }

  protected override sweepsThroughInRootLinks(): boolean {
    return this.global;
  }

  constructor({
    outputRoot = process.cwd(),
    inputRoots,
    toolTarget,
    getFactory = defaultGetFactory,
    global = false,
    dryRun = false,
    logger,
    featureOptions,
  }: {
    outputRoot?: string;
    inputRoots?: readonly [string, ...string[]] | readonly string[];
    toolTarget: ToolTarget;
    getFactory?: GetFactory;
    global?: boolean;
    dryRun?: boolean;
    logger: Logger;
    featureOptions?: FeatureOptions;
  }) {
    super({ outputRoot, inputRoots, dryRun, logger });
    const result = v.safeParse(IgnoreProcessorToolTargetSchema, toolTarget);
    if (!result.success) {
      throw new Error(
        `Invalid tool target for IgnoreProcessor: ${toolTarget}. ${formatError(result.error)}`,
      );
    }
    this.toolTarget = result.data;
    this.getFactory = getFactory;
    this.featureOptions = featureOptions;
    this.global = global;
  }

  /**
   * Implementation of abstract method from FeatureProcessor
   *
   * Load and parse the rulesync ignore file. `inputRoots[i]` is a source
   * tree itself (e.g. `/repo/.rulesync.local`); the recommended `.aiignore`
   * lives directly inside it. The legacy `.rulesyncignore` is shared at the
   * project root, so it is intentionally not considered when choosing which
   * source tree wins; `RulesyncIgnore.fromFile` still uses it as a fallback
   * for the chosen tree.
   *
   * When multiple input roots are configured, the last root that provides
   * an ignore file wins entirely (whole-file replacement — no line-level
   * merge in this slice; see the "Deliberately out of scope" section of
   * the inputRoots plan for context). If no root has the file, fall back
   * to the primary root's path so `RulesyncIgnore.fromFile` raises the same
   * `RulesyncSourceNotFoundError` it would in the single-root case.
   */
  async loadRulesyncFiles(): Promise<RulesyncFile[]> {
    const paths = RulesyncIgnore.getSettablePaths();
    const relativePaths = getRulesyncSourceCandidates({ paths })
      .filter((candidate) => candidate.relativeDirPath === paths.recommended.relativeDirPath)
      .map((candidate) => candidate.relativeFilePath);
    try {
      const winningRoot = await pickLastRootWithFile({
        inputRoots: this.inputRoots,
        relativePaths,
        logger: this.logger,
        artifactName: "The ignore file (.aiignore)",
      });
      const sourceTree = winningRoot ?? this.inputRoots[0];

      return [
        await RulesyncIgnore.fromFile({
          outputRoot: dirname(sourceTree),
          relativeDirPath: basename(sourceTree),
        }),
      ];
    } catch (error) {
      this.reportRulesyncSourceLoadError({
        message: `Failed to load rulesync ignore file (${RULESYNC_AIIGNORE_RELATIVE_FILE_PATH})`,
        error,
      });
      return [];
    }
  }

  /**
   * Implementation of abstract method from FeatureProcessor
   * Load tool-specific ignore configurations and parse them into ToolIgnore instances
   */
  async loadToolFiles({
    forDeletion = false,
  }: {
    forDeletion?: boolean;
  } = {}): Promise<ToolFile[]> {
    try {
      const factory = this.getFactory(this.toolTarget);
      const paths = factory.class.getSettablePaths({
        options: this.featureOptions,
        global: this.global,
      });

      if (forDeletion) {
        const toolIgnore = factory.class.forDeletion({
          outputRoot: this.outputRoot,
          relativeDirPath: paths.relativeDirPath,
          relativeFilePath: paths.relativeFilePath,
          global: this.global,
        });
        const hasOwnershipGuard = factory.class.canDeleteAuxiliaryFiles !== undefined;
        const canDelete =
          !hasOwnershipGuard ||
          (await factory.class.canDeleteAuxiliaryFiles?.({ outputRoot: this.outputRoot })) === true;
        if (!canDelete) return [];
        const auxiliaryFiles = hasOwnershipGuard
          ? await factory.class.getAuxiliaryFiles?.({
              toolIgnore,
              outputRoot: this.outputRoot,
            })
          : [];
        return [toolIgnore, ...(auxiliaryFiles ?? [])].filter((file) => file.isDeletable());
      }

      const toolIgnores = await this.loadToolIgnores();
      return toolIgnores;
    } catch (error) {
      const message = `Failed to load tool files for ${this.toolTarget}`;
      const reason = formatError(error);
      // The tool's own config simply not being there yet is the normal first
      // run, so it stays at debug. Matching on `code` rather than on the
      // message keeps a wrapped or localized error from being read as absence.
      if (isFileNotFoundError(error)) {
        this.logger.debug(`${message}: ${reason}`);
      } else {
        reportToolLoadError({ logger: this.logger, message, reason });
      }
      return [];
    }
  }

  async loadToolIgnores(): Promise<ToolIgnore[]> {
    const factory = this.getFactory(this.toolTarget);
    return [
      await factory.class.fromFile({
        outputRoot: this.outputRoot,
        options: this.featureOptions,
        global: this.global,
      }),
    ];
  }

  /**
   * Implementation of abstract method from FeatureProcessor
   * Convert RulesyncFile[] to ToolFile[]
   */
  async convertRulesyncFilesToToolFiles(rulesyncFiles: RulesyncFile[]): Promise<ToolFile[]> {
    const rulesyncIgnore = rulesyncFiles.find(
      (file): file is RulesyncIgnore => file instanceof RulesyncIgnore,
    );

    if (!rulesyncIgnore) {
      throw new Error(`No ${RULESYNC_AIIGNORE_RELATIVE_FILE_PATH} found.`);
    }

    const factory = this.getFactory(this.toolTarget);
    const toolIgnore = await factory.class.fromRulesyncIgnore({
      outputRoot: this.outputRoot,
      rulesyncIgnore,
      options: this.featureOptions,
      global: this.global,
      logger: this.logger,
    });

    const auxiliaryFiles = await factory.class.getAuxiliaryFiles?.({
      toolIgnore,
      outputRoot: this.outputRoot,
    });
    return auxiliaryFiles ? [toolIgnore, ...auxiliaryFiles] : [toolIgnore];
  }

  /**
   * Implementation of abstract method from FeatureProcessor
   * Convert ToolFile[] to RulesyncFile[]
   */
  async convertToolFilesToRulesyncFiles(toolFiles: ToolFile[]): Promise<RulesyncFile[]> {
    const toolIgnores = toolFiles.filter((file): file is ToolIgnore => file instanceof ToolIgnore);

    const rulesyncIgnores = toolIgnores.map((toolIgnore) => {
      return toolIgnore.toRulesyncIgnore();
    });

    return rulesyncIgnores;
  }

  /**
   * Implementation of abstract method from FeatureProcessor
   * Return the tool targets that this processor supports
   */
  static getToolTargets({ global = false }: { global?: boolean } = {}): ToolTarget[] {
    if (global) {
      return ignoreProcessorGlobalToolTargets;
    }
    return ignoreProcessorToolTargets;
  }
}
