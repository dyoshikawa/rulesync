import { basename, dirname, join, relative } from "node:path";

import { WORKFLOWS_FEATURE_SUBDIR } from "../../constants/rulesync-paths.js";
import { FeatureProcessor, mergeByCaseInsensitiveIdentity } from "../../types/feature-processor.js";
import type { RulesyncFile } from "../../types/rulesync-file.js";
import type { ToolFile } from "../../types/tool-file.js";
import { workflowsProcessorToolTargetTuple } from "../../types/tool-target-tuples.js";
import type { ToolTarget } from "../../types/tool-targets.js";
import { formatError } from "../../utils/error.js";
import {
  directoryExistsStrict,
  findFilesByGlobs,
  isFileSystemError,
  listDirectoryEntryNames,
} from "../../utils/file.js";
import type { Logger } from "../../utils/logger.js";
import * as v from "../../utils/valibot.js";
import { ClaudecodePluginWorkflow } from "./claudecode-plugin-workflow.js";
import { ClaudecodeWorkflow } from "./claudecode-workflow.js";
import {
  hasWorkflowMetaExport,
  RulesyncWorkflow,
  WORKFLOW_FILE_EXTENSION,
} from "./rulesync-workflow.js";
import {
  ToolWorkflow,
  type ToolWorkflowForDeletionParams,
  type ToolWorkflowFromFileParams,
  type ToolWorkflowFromRulesyncWorkflowParams,
  type ToolWorkflowSettablePaths,
} from "./tool-workflow.js";
import { ZcodeWorkflow } from "./zcode-workflow.js";

export type WorkflowsProcessorToolTarget = (typeof workflowsProcessorToolTargetTuple)[number];

export const WorkflowsProcessorToolTargetSchema = v.picklist(workflowsProcessorToolTargetTuple);

type ToolWorkflowFactory = {
  class: {
    getSettablePaths(options?: { global?: boolean }): ToolWorkflowSettablePaths;
    getFileExtension(): string;
    getUnsupportedReason(rulesyncWorkflow: RulesyncWorkflow): string | undefined;
    fromRulesyncWorkflow(params: ToolWorkflowFromRulesyncWorkflowParams): ToolWorkflow;
    fromFile(params: ToolWorkflowFromFileParams): Promise<ToolWorkflow>;
    forDeletion(params: ToolWorkflowForDeletionParams): ToolWorkflow;
  };
  meta: {
    supportsProject: boolean;
    supportsGlobal: boolean;
    /**
     * Leave the output directory out of the derived `.gitignore`. Set for the
     * plugin-root `workflows/`, whose `**\/workflows/` glob would also hide
     * `.github/workflows/` and `.rulesync/workflows/`.
     */
    skipGitignore?: boolean;
  };
};

export const toolWorkflowFactories = new Map<WorkflowsProcessorToolTarget, ToolWorkflowFactory>([
  // Saved workflows load from `.claude/workflows/` and `~/.claude/workflows/`.
  // https://code.claude.com/docs/en/workflows#save-the-workflow-for-reuse
  [
    "claudecode",
    { class: ClaudecodeWorkflow, meta: { supportsProject: true, supportsGlobal: true } },
  ],
  // A plugin ships workflows in `workflows/` at the plugin root.
  // https://code.claude.com/docs/en/workflows#distribute-a-workflow-in-a-plugin
  [
    "claudecode-plugin",
    {
      class: ClaudecodePluginWorkflow,
      meta: { supportsProject: true, supportsGlobal: false, skipGitignore: true },
    },
  ],
  // Saved workflows load from `.zcode/workflows/<name>.dwf.ts` and
  // `~/.zcode/workflows/<name>.dwf.ts`.
  // https://zcode.z.ai/en/docs/workflow
  ["zcode", { class: ZcodeWorkflow, meta: { supportsProject: true, supportsGlobal: true } }],
]);

/**
 * Generates and imports dynamic workflows (Claude Code, ZCode). A workflow is a
 * single plain-JavaScript file, copied verbatim from
 * `.rulesync/workflows/<name>.js` to every workflows target of the run, under
 * the file extension the target uses.
 */
export class WorkflowsProcessor extends FeatureProcessor {
  private readonly toolTarget: WorkflowsProcessorToolTarget;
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
    const result = v.safeParse(WorkflowsProcessorToolTargetSchema, toolTarget);
    if (!result.success) {
      throw new Error(
        `Invalid tool target for WorkflowsProcessor: ${toolTarget}. ${formatError(result.error)}`,
      );
    }
    this.toolTarget = result.data;
    this.global = global;
  }

  private getFactory(): ToolWorkflowFactory {
    const factory = toolWorkflowFactories.get(this.toolTarget);
    if (!factory) throw new Error(`Unsupported tool target: ${this.toolTarget}`);
    return factory;
  }

  async convertRulesyncFilesToToolFiles(rulesyncFiles: RulesyncFile[]): Promise<ToolFile[]> {
    const factory = this.getFactory();
    return rulesyncFiles
      .filter((file): file is RulesyncWorkflow => file instanceof RulesyncWorkflow)
      .filter((rulesyncWorkflow) => {
        const reason = factory.class.getUnsupportedReason(rulesyncWorkflow);
        if (reason === undefined) return true;
        this.logger.warn(
          `Skipping workflow ${rulesyncWorkflow.getRelativePathFromCwd()} for ${this.toolTarget}: ${reason}`,
        );
        return false;
      })
      .map((rulesyncWorkflow) =>
        factory.class.fromRulesyncWorkflow({
          outputRoot: this.outputRoot,
          rulesyncWorkflow,
          global: this.global,
        }),
      );
  }

  async convertToolFilesToRulesyncFiles(toolFiles: ToolFile[]): Promise<RulesyncFile[]> {
    return toolFiles
      .filter((file): file is ToolWorkflow => file instanceof ToolWorkflow)
      .map((toolWorkflow) => {
        const lossWarning = toolWorkflow.getImportLossWarning();
        if (lossWarning !== undefined) {
          this.logger.warn(`Workflow ${toolWorkflow.getRelativePathFromCwd()}: ${lossWarning}`);
        }
        return toolWorkflow.toRulesyncWorkflow();
      });
  }

  private async loadRulesyncFilesForRoot(sourceTree: string): Promise<RulesyncWorkflow[]> {
    const workflowsDir = join(sourceTree, WORKFLOWS_FEATURE_SUBDIR);
    // Strict: a source directory symlinked at a tree that is missing must not
    // read as "this feature has no sources", which would let `--delete` sweep
    // away everything generated from it.
    if (!(await directoryExistsStrict(workflowsDir))) {
      this.logger.debug(`Rulesync workflows directory not found: ${workflowsDir}`);
      return [];
    }

    const entries = await listDirectoryEntryNames(workflowsDir);
    const scriptFiles = entries
      .filter((entry) => entry.endsWith(WORKFLOW_FILE_EXTENSION))
      .toSorted();

    const rulesyncWorkflows: RulesyncWorkflow[] = [];
    for (const scriptFile of scriptFiles) {
      const filePath = join(workflowsDir, scriptFile);
      try {
        const rulesyncWorkflow = await RulesyncWorkflow.fromFile({
          outputRoot: dirname(sourceTree),
          relativeDirPath: join(basename(sourceTree), WORKFLOWS_FEATURE_SUBDIR),
          relativeFilePath: scriptFile,
        });
        if (!hasWorkflowMetaExport(rulesyncWorkflow.getFileContent())) {
          this.logger.warn(
            `Workflow ${filePath} has no \`export const meta = { name, description }\` block. Claude Code names a workflow command after \`meta.name\`, so it may not load this script as a command.`,
          );
        }
        rulesyncWorkflows.push(rulesyncWorkflow);
      } catch (error) {
        if (isFileSystemError(error)) {
          this.reportRulesyncSourceLoadError({
            message: `Failed to read workflow file ${filePath}`,
            error,
          });
          continue;
        }
        throw error;
      }
    }
    return rulesyncWorkflows;
  }

  /**
   * Load `.rulesync/workflows/*.js` from every input root, a later root's
   * script replacing an earlier root's script of the same file name.
   */
  async loadRulesyncFiles(): Promise<RulesyncFile[]> {
    const perRoot = await Promise.all(
      this.inputRoots.map((root) => this.loadRulesyncFilesForRoot(root)),
    );
    return mergeByCaseInsensitiveIdentity({
      perRoot,
      identity: (workflow) => workflow.getRelativeFilePath(),
      artifactName: "workflow",
      logger: this.logger,
    });
  }

  async loadToolFiles({
    forDeletion = false,
  }: {
    forDeletion?: boolean;
  } = {}): Promise<ToolFile[]> {
    const factory = this.getFactory();
    const paths = factory.class.getSettablePaths({ global: this.global });
    const baseDir = join(this.outputRoot, paths.relativeDirPath);
    const filePaths = await findFilesByGlobs(`*${factory.class.getFileExtension()}`, {
      cwd: baseDir,
      followSymbolicLinks: !forDeletion,
    });

    if (forDeletion) {
      return filePaths
        .map((path) =>
          factory.class.forDeletion({
            outputRoot: this.outputRoot,
            relativeDirPath: paths.relativeDirPath,
            relativeFilePath: relative(baseDir, path),
            global: this.global,
          }),
        )
        .filter((workflow) => workflow.isDeletable());
    }

    const loaded = await Promise.all(
      filePaths.map((path) =>
        factory.class.fromFile({
          outputRoot: this.outputRoot,
          relativeDirPath: paths.relativeDirPath,
          relativeFilePath: relative(baseDir, path),
          global: this.global,
        }),
      ),
    );
    this.logger.debug(
      `Successfully loaded ${loaded.length} ${this.toolTarget} workflows from ${paths.relativeDirPath}`,
    );
    return loaded;
  }

  static getToolTargets({
    global = false,
  }: { global?: boolean; importOnly?: boolean } = {}): ToolTarget[] {
    return workflowsProcessorToolTargetTuple.filter((target) => {
      const meta = toolWorkflowFactories.get(target)?.meta;
      return global ? meta?.supportsGlobal : meta?.supportsProject;
    });
  }

  static getFactory(target: ToolTarget): ToolWorkflowFactory | undefined {
    const result = v.safeParse(WorkflowsProcessorToolTargetSchema, target);
    return result.success ? toolWorkflowFactories.get(result.data) : undefined;
  }
}
