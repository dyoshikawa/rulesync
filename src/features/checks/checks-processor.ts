import { basename, dirname, join, relative } from "node:path";

import { AUGMENTCODE_CODE_REVIEW_GUIDELINES_FILE_NAME } from "../../constants/augmentcode-paths.js";
import { CURSOR_BUGBOT_FILE_NAME } from "../../constants/cursor-paths.js";
import { SKILL_FILE_NAME } from "../../constants/general.js";
import { GITLABDUO_MR_REVIEW_INSTRUCTIONS_FILE_NAME } from "../../constants/gitlabduo-paths.js";
import { KIRO_REVIEW_RULES_FILE_NAME } from "../../constants/kiro-paths.js";
import { QWENCODE_REVIEW_RULES_FILE_NAME } from "../../constants/qwencode-paths.js";
import { ROVODEV_REVIEW_AGENT_FILE_NAME } from "../../constants/rovodev-paths.js";
import { CHECKS_FEATURE_SUBDIR } from "../../constants/rulesync-paths.js";
import { TAKT_CONFIG_FILE_NAME } from "../../constants/takt-paths.js";
import { FeatureProcessor, mergeByCaseInsensitiveIdentity } from "../../types/feature-processor.js";
import { RulesyncFile } from "../../types/rulesync-file.js";
import { ToolFile } from "../../types/tool-file.js";
import { checksProcessorToolTargetTuple } from "../../types/tool-target-tuples.js";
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
import { CODEX_REVIEW_SECTION_FILE_NAME } from "../shared/codex-review-section.js";
import { AmpCheck } from "./amp-check.js";
import { AugmentcodeCheck } from "./augmentcode-check.js";
import { ClaudecodeCheck } from "./claudecode-check.js";
import { CodexcliCheck } from "./codexcli-check.js";
import { CursorCheck } from "./cursor-check.js";
import { FactorydroidCheck } from "./factorydroid-check.js";
import { GitlabduoCheck } from "./gitlabduo-check.js";
import { GooseCheck } from "./goose-check.js";
import { HermesagentCheck } from "./hermesagent-check.js";
import { KiloCheck } from "./kilo-check.js";
import { KiroCheck } from "./kiro-check.js";
import { QwencodeCheck } from "./qwencode-check.js";
import { ROOT_REVIEW_MD_FILE_NAME } from "./root-review-md-check.js";
import { RovodevCheck } from "./rovodev-check.js";
import { RulesyncCheck } from "./rulesync-check.js";
import { TaktCheck } from "./takt-check.js";
import { TAKT_MACHINE_CHECK_FILE_PATTERNS } from "./takt-machine-check.js";
import {
  ToolCheck,
  ToolCheckForDeletionParams,
  ToolCheckFromFileParams,
  ToolCheckFromRulesyncCheckParams,
  ToolCheckFromRulesyncChecksParams,
  ToolCheckSettablePaths,
} from "./tool-check.js";

/**
 * Factory entry for each tool check class.
 * Stores the class reference and metadata for a tool.
 */
type ToolCheckFactory = {
  class: {
    isTargetedByRulesyncCheck(rulesyncCheck: RulesyncCheck): boolean;
    fromRulesyncCheck(params: ToolCheckFromRulesyncCheckParams): ToolCheck;
    /** Set instead of `fromRulesyncCheck` when checks share one output file. */
    fromRulesyncChecks?(params: ToolCheckFromRulesyncChecksParams): Promise<ToolCheck[]>;
    fromFile(params: ToolCheckFromFileParams): Promise<ToolCheck>;
    forDeletion(params: ToolCheckForDeletionParams): ToolCheck;
    getSettablePaths(options?: { global?: boolean }): ToolCheckSettablePaths;
    getAuxiliaryFiles?(params: {
      toolChecks: ToolCheck[];
      outputRoot?: string;
      global?: boolean;
    }): Promise<ToolFile[]> | ToolFile[];
    canDeleteAuxiliaryFiles?(params: { outputRoot: string }): Promise<boolean> | boolean;
  };
  meta: {
    /** Whether the tool supports global (user-level) checks */
    supportsGlobal: boolean;
    /**
     * Whether the tool supports project checks. Defaults to `true`; a target
     * whose project location another target already writes (Goose's
     * `.agents/checks/`, written by `amp`) sets `false` and is global-only.
     */
    supportsProject?: boolean;
    /** File pattern(s) for import (e.g., "*.md") */
    filePattern: string | string[];
    /**
     * Whether the upstream reviewer reads this output from the **committed**
     * repository (Cursor Bugbot, Rovo Dev's code reviewer). The gitignore
     * derivation skips such outputs — ignoring them would disable the very
     * feature the adapter generates. Future checks adapters whose upstream
     * reads from the committed tree should set this too.
     */
    committedOutput?: boolean;
    /**
     * Printed once per generate run that emits checks for this target, when
     * the upstream tool has deprecated the surface rulesync writes.
     */
    deprecationWarning?: string;
  };
};

/**
 * Supported tool targets for ChecksProcessor.
 * Using a tuple to preserve order for consistent iteration.
 */
export type ChecksProcessorToolTarget = (typeof checksProcessorToolTargetTuple)[number];

// Schema for runtime validation
export const ChecksProcessorToolTargetSchema = v.picklist(checksProcessorToolTargetTuple);

/**
 * Factory Map mapping tool targets to their check factories.
 * Using Map to preserve insertion order for consistent iteration.
 */
export const toolCheckFactories = new Map<ChecksProcessorToolTarget, ToolCheckFactory>([
  [
    "amp",
    {
      // Amp reads code review checks from `.agents/checks/` (project) and
      // `~/.config/amp/checks/` (global) as Markdown files with YAML frontmatter.
      // Amp has deprecated these checks and the `@amp/review-checks` plugin
      // that runs them; the output is kept because Goose discovers the same
      // `.agents/checks/` directory.
      // https://ampcode.com/docs/review
      class: AmpCheck,
      meta: {
        supportsGlobal: true,
        filePattern: "*.md",
        deprecationWarning:
          "Amp removed `amp review` and deprecated project-defined checks, including the `@amp/review-checks` plugin that runs them (https://ampcode.com/docs/review). The amp checks output may have no effect.",
      },
    },
  ],
  [
    "augmentcode",
    {
      // Augment Code Review reads one YAML guidelines file of named areas, so
      // every check targeting AugmentCode collapses into
      // `.augment/code_review_guidelines.yaml`.
      // https://docs.augmentcode.com/codereview/review-guidelines
      class: AugmentcodeCheck,
      // `committedOutput`: the reviewer reads the guidelines from the committed
      // repository, so the derived .gitignore must not ignore the file.
      meta: {
        supportsGlobal: false,
        filePattern: AUGMENTCODE_CODE_REVIEW_GUIDELINES_FILE_NAME,
        committedOutput: true,
      },
    },
  ],
  [
    "claudecode",
    {
      // Claude Code's Code Review service and its local `/code-review` read
      // review-only instructions from the repository-root `REVIEW.md` — the
      // same file the `kilo` target writes, so the two share one adapter base.
      // https://code.claude.com/docs/en/code-review-customize
      class: ClaudecodeCheck,
      // `committedOutput`: the reviewer reads REVIEW.md from the default
      // branch, so the derived .gitignore must not ignore it.
      meta: {
        supportsGlobal: false,
        filePattern: ROOT_REVIEW_MD_FILE_NAME,
        committedOutput: true,
      },
    },
  ],
  [
    "codexcli",
    {
      // Codex cloud GitHub code review follows the `## Code Review Rules`
      // section of the repository-root `AGENTS.md`. The file is the rules
      // feature's, so every check targeting Codex collapses into one marked
      // section of it, which the rules writer keeps when it rewrites the file
      // (see `codex-review-section.ts`).
      // https://learn.chatgpt.com/docs/third-party/github.md
      class: CodexcliCheck,
      // `committedOutput`: the reviewer reads AGENTS.md from the repository,
      // so the derived .gitignore must not ignore it on the checks' account.
      meta: {
        supportsGlobal: false,
        filePattern: CODEX_REVIEW_SECTION_FILE_NAME,
        committedOutput: true,
      },
    },
  ],
  [
    "cursor",
    {
      // Bugbot reads one aggregated instruction file per directory, so every
      // check targeting Cursor collapses into the root `.cursor/BUGBOT.md`.
      // https://cursor.com/docs/bugbot
      class: CursorCheck,
      // `committedOutput`: Bugbot only sees BUGBOT.md when it is checked into
      // the repository, so the derived .gitignore must not ignore it.
      meta: { supportsGlobal: false, filePattern: CURSOR_BUGBOT_FILE_NAME, committedOutput: true },
    },
  ],
  [
    "factorydroid",
    {
      // Factory's automated code review has no dedicated instruction file: it
      // reads a skill named `review-guidelines`, so every check targeting
      // Factory Droid collapses into
      // `.factory/skills/review-guidelines/SKILL.md`.
      // https://docs.factory.com/automations/code-review-ci
      class: FactorydroidCheck,
      // `committedOutput`: Droid reads the skill from the checked-out
      // repository, so the derived .gitignore must not ignore it — including
      // via the `**/.factory/skills/` entry the skills feature contributes.
      meta: { supportsGlobal: false, filePattern: SKILL_FILE_NAME, committedOutput: true },
    },
  ],
  [
    "gitlabduo",
    {
      // GitLab Duo Code Review Flow reads one YAML list of instruction groups,
      // so every check targeting GitLab Duo collapses into
      // `.gitlab/duo/mr-review-instructions.yaml`.
      // https://docs.gitlab.com/user/duo_agent_platform/customize/review_instructions/
      class: GitlabduoCheck,
      // `committedOutput`: the review reads the file from the repository, so
      // the derived .gitignore must not ignore it.
      meta: {
        supportsGlobal: false,
        filePattern: GITLABDUO_MR_REVIEW_INSTRUCTIONS_FILE_NAME,
        committedOutput: true,
      },
    },
  ],
  [
    "goose",
    {
      // Goose discovers `~/.config/goose/checks/*.md` globally. Since v1.60.0
      // (`goose review` removed) it only lists checks as agent sources and no
      // longer runs them. Its project directory is the cross-tool
      // `.agents/checks/` that the `amp` target writes, so Goose is
      // global-only here.
      class: GooseCheck,
      meta: { supportsGlobal: true, supportsProject: false, filePattern: "*.md" },
    },
  ],
  [
    "hermesagent",
    {
      class: HermesagentCheck,
      meta: { supportsGlobal: false, filePattern: "*.json" },
    },
  ],
  [
    "kilo",
    {
      // Kilo Code Reviews reads one plain-Markdown guidance file, so every
      // check targeting Kilo collapses into the repository-root `REVIEW.md`
      // (shared with the `claudecode` target).
      // https://kilo.ai/docs/automate/code-reviews
      class: KiloCheck,
      // `committedOutput`: the reviewer reads REVIEW.md from the PR/MR base
      // branch, so the derived .gitignore must not ignore it.
      meta: { supportsGlobal: false, filePattern: ROOT_REVIEW_MD_FILE_NAME, committedOutput: true },
    },
  ],
  [
    "kiro-cli",
    {
      // Kiro reviewer (Preview) reads one YAML file of enforced rules, so every
      // check targeting either Kiro target collapses into the repository-root
      // `REVIEW_RULES.yaml`. Both Kiro targets write that same file.
      // https://github.com/kirodotdev/kiro-reviewer-action#give-kiro-repository-specific-guidance
      class: KiroCheck,
      // `committedOutput`: Kiro reads the file from the merge base, so the
      // derived .gitignore must not ignore it.
      meta: {
        supportsGlobal: false,
        filePattern: KIRO_REVIEW_RULES_FILE_NAME,
        committedOutput: true,
      },
    },
  ],
  [
    "kiro-ide",
    {
      // Same file and adapter as `kiro-cli` above: the IDE and the CLI run the
      // same Kiro reviewer.
      class: KiroCheck,
      meta: {
        supportsGlobal: false,
        filePattern: KIRO_REVIEW_RULES_FILE_NAME,
        committedOutput: true,
      },
    },
  ],
  [
    "qwencode",
    {
      // Qwen Code's `/review` reads one plain-Markdown rules file, so every
      // check targeting Qwen Code collapses into `.qwen/review-rules.md`.
      // https://qwenlm.github.io/qwen-code-docs/en/users/features/code-review/
      class: QwencodeCheck,
      // `committedOutput`: PR reviews read the rules from the base branch, so
      // the derived .gitignore must not ignore the file.
      meta: {
        supportsGlobal: false,
        filePattern: QWENCODE_REVIEW_RULES_FILE_NAME,
        committedOutput: true,
      },
    },
  ],
  [
    "rovodev",
    {
      // Rovo Dev reads one plain-Markdown instruction file for code reviews, so
      // every check targeting it collapses into `.rovodev/.review-agent.md`.
      // https://support.atlassian.com/rovo/docs/set-custom-instructions-for-code-reviews/
      class: RovodevCheck,
      // `committedOutput`: Rovo Dev's code reviewer reads .review-agent.md
      // from the committed repository, so the derived .gitignore must not
      // ignore it.
      meta: {
        supportsGlobal: false,
        filePattern: ROVODEV_REVIEW_AGENT_FILE_NAME,
        committedOutput: true,
      },
    },
  ],
  [
    "takt",
    {
      // Takt's quality gates live in the `workflow_overrides` block of the
      // shared `.takt/config.yaml`, so every check collapses into that one file.
      // https://github.com/nrslib/takt/blob/main/docs/workflows.md
      class: TaktCheck,
      // Machine checks (Takt 0.80.0+) add one definition file each under
      // rulesync's own `checks/<namespace>/`, listed so `--delete` can sweep
      // the ones no check produces any more.
      meta: {
        supportsGlobal: true,
        filePattern: [TAKT_CONFIG_FILE_NAME, ...TAKT_MACHINE_CHECK_FILE_PATTERNS],
      },
    },
  ],
]);

/**
 * Factory retrieval function type for dependency injection.
 * Allows injecting custom factory implementations for testing purposes.
 */
type GetFactory = (target: ChecksProcessorToolTarget) => ToolCheckFactory;

const defaultGetFactory: GetFactory = (target) => {
  const factory = toolCheckFactories.get(target);
  if (!factory) {
    throw new Error(`Unsupported tool target: ${target}`);
  }
  return factory;
};

// Derive tool target arrays from factory metadata
const allToolTargetKeys = [...toolCheckFactories.keys()];

const checksProcessorToolTargets: ToolTarget[] = allToolTargetKeys.filter((target) => {
  const factory = toolCheckFactories.get(target);
  return factory?.meta.supportsProject !== false;
});

const checksProcessorToolTargetsGlobal: ToolTarget[] = allToolTargetKeys.filter((target) => {
  const factory = toolCheckFactories.get(target);
  return factory?.meta.supportsGlobal ?? false;
});

export class ChecksProcessor extends FeatureProcessor {
  private readonly toolTarget: ChecksProcessorToolTarget;
  private readonly global: boolean;

  protected override isGlobalScope(): boolean {
    return this.global;
  }

  protected override sweepsThroughInRootLinks(): boolean {
    return this.global;
  }
  private readonly getFactory: GetFactory;

  constructor({
    outputRoot = process.cwd(),
    inputRoots,
    toolTarget,
    global = false,
    getFactory = defaultGetFactory,
    dryRun = false,
    logger,
  }: {
    outputRoot?: string;
    inputRoots?: readonly [string, ...string[]] | readonly string[];
    toolTarget: ToolTarget;
    global?: boolean;
    getFactory?: GetFactory;
    dryRun?: boolean;
    logger: Logger;
  }) {
    super({ outputRoot, inputRoots, dryRun, logger });
    const result = v.safeParse(ChecksProcessorToolTargetSchema, toolTarget);
    if (!result.success) {
      throw new Error(
        `Invalid tool target for ChecksProcessor: ${toolTarget}. ${formatError(result.error)}`,
      );
    }
    this.toolTarget = result.data;
    this.global = global;
    this.getFactory = getFactory;
  }

  async convertRulesyncFilesToToolFiles(rulesyncFiles: RulesyncFile[]): Promise<ToolFile[]> {
    const rulesyncChecks = rulesyncFiles.filter(
      (file): file is RulesyncCheck => file instanceof RulesyncCheck,
    );

    const factory = this.getFactory(this.toolTarget);

    const targeted = rulesyncChecks.filter((rulesyncCheck) =>
      factory.class.isTargetedByRulesyncCheck(rulesyncCheck),
    );
    if (targeted.length > 0 && factory.meta.deprecationWarning) {
      this.logger.warn(factory.meta.deprecationWarning);
    }

    const toolChecks = factory.class.fromRulesyncChecks
      ? await factory.class.fromRulesyncChecks({
          outputRoot: this.outputRoot,
          relativeDirPath: RulesyncCheck.getSettablePaths().relativeDirPath,
          rulesyncChecks: targeted,
          global: this.global,
          logger: this.logger,
        })
      : targeted.map((rulesyncCheck) =>
          factory.class.fromRulesyncCheck({
            outputRoot: this.outputRoot,
            relativeDirPath: RulesyncCheck.getSettablePaths().relativeDirPath,
            rulesyncCheck,
            global: this.global,
          }),
        );
    const auxiliaryFiles = await factory.class.getAuxiliaryFiles?.({
      toolChecks,
      outputRoot: this.outputRoot,
      global: this.global,
    });
    return auxiliaryFiles ? [...toolChecks, ...auxiliaryFiles] : toolChecks;
  }

  async convertToolFilesToRulesyncFiles(toolFiles: ToolFile[]): Promise<RulesyncFile[]> {
    const toolChecks = toolFiles.filter((file): file is ToolCheck => file instanceof ToolCheck);

    return toolChecks.flatMap((toolCheck) => toolCheck.toRulesyncChecks({ logger: this.logger }));
  }

  /**
   * Load check files from a single source-tree's `checks/` subtree.
   * `sourceTree` is the source tree itself (e.g. `/repo/.rulesync` or
   * `/repo/.rulesync.local`).
   */
  private async loadRulesyncFilesForRoot(sourceTree: string): Promise<RulesyncCheck[]> {
    const treeParent = dirname(sourceTree);
    const treeName = basename(sourceTree);
    const treeChecksDirPath = join(treeName, CHECKS_FEATURE_SUBDIR);
    const checksDir = join(sourceTree, CHECKS_FEATURE_SUBDIR);
    // Strict: a source directory symlinked at a tree that is missing must not
    // read as "this feature has no sources", which would let `--delete` sweep
    // away everything generated from it.
    const dirExists = await directoryExistsStrict(checksDir);

    if (!dirExists) {
      this.logger.debug(`Rulesync checks directory not found: ${checksDir}`);
      return [];
    }

    const entries = await listDirectoryEntryNames(checksDir);
    const mdFiles = entries.filter((file) => file.endsWith(".md"));

    if (mdFiles.length === 0) {
      this.logger.debug(`No markdown files found in rulesync checks directory: ${checksDir}`);
      return [];
    }

    this.logger.debug(`Found ${mdFiles.length} check files in ${checksDir}`);

    const rulesyncChecks: RulesyncCheck[] = [];

    for (const mdFile of mdFiles) {
      const filepath = join(checksDir, mdFile);

      try {
        const rulesyncCheck = await RulesyncCheck.fromFile({
          outputRoot: treeParent,
          relativeDirPath: treeChecksDirPath,
          relativeFilePath: mdFile,
          validate: true,
        });

        rulesyncChecks.push(rulesyncCheck);
        this.logger.debug(`Successfully loaded check: ${mdFile}`);
      } catch (error) {
        // Unreadable is not unparseable, exactly as in the subagents loader.
        if (isFileSystemError(error)) {
          this.reportRulesyncSourceLoadError({
            message: `Failed to read check file ${filepath}`,
            error,
          });
          continue;
        }

        // A warning rather than a source-load failure, for the same reason as
        // the subagents loader: `checks/` holds free-form Markdown too, and
        // failing here would freeze this feature's orphan sweep.
        this.logger.warn(`Failed to load check file ${filepath}: ${formatError(error)}`);
        continue;
      }
    }

    return rulesyncChecks;
  }

  /**
   * Implementation of abstract method from Processor
   * Load and parse rulesync check files from every configured input root's
   * `.rulesync/checks/` directory, merging by relative file path so a check
   * from a later root replaces the earlier root's copy.
   */
  async loadRulesyncFiles(): Promise<RulesyncFile[]> {
    const perRoot = await Promise.all(
      this.inputRoots.map((root) => this.loadRulesyncFilesForRoot(root)),
    );

    const rulesyncChecks = mergeByCaseInsensitiveIdentity({
      perRoot,
      identity: (check) => check.getRelativeFilePath(),
      artifactName: "check",
      logger: this.logger,
    });

    this.logger.debug(`Successfully loaded ${rulesyncChecks.length} rulesync checks`);

    return rulesyncChecks;
  }

  /**
   * Implementation of abstract method from Processor
   * Load tool-specific check files and parse them into ToolCheck instances
   */
  async loadToolFiles({
    forDeletion = false,
  }: {
    forDeletion?: boolean;
  } = {}): Promise<ToolFile[]> {
    const factory = this.getFactory(this.toolTarget);
    const paths = factory.class.getSettablePaths({ global: this.global });

    const baseDir = join(this.outputRoot, paths.relativeDirPath);
    const checkFilePaths = await findFilesByGlobs(factory.meta.filePattern, {
      cwd: baseDir,
      followSymbolicLinks: !forDeletion,
    });

    const toRelativeFilePath = (path: string): string => relative(baseDir, path);

    if (forDeletion) {
      const toolChecks = checkFilePaths
        .map((path) =>
          factory.class.forDeletion({
            outputRoot: this.outputRoot,
            relativeDirPath: paths.relativeDirPath,
            relativeFilePath: toRelativeFilePath(path),
            global: this.global,
          }),
        )
        .filter((check) => check.isDeletable());
      const hasOwnershipGuard = factory.class.canDeleteAuxiliaryFiles !== undefined;
      const canDelete =
        !hasOwnershipGuard ||
        (await factory.class.canDeleteAuxiliaryFiles?.({ outputRoot: this.outputRoot })) === true;
      if (!canDelete) return [];
      const auxiliaryFiles = hasOwnershipGuard
        ? await factory.class.getAuxiliaryFiles?.({
            toolChecks,
            outputRoot: this.outputRoot,
            global: this.global,
          })
        : [];
      return [...toolChecks, ...(auxiliaryFiles ?? [])].filter((file) => file.isDeletable());
    }

    const loaded = await Promise.all(
      checkFilePaths.map((path) =>
        factory.class.fromFile({
          outputRoot: this.outputRoot,
          relativeDirPath: paths.relativeDirPath,
          relativeFilePath: toRelativeFilePath(path),
          global: this.global,
        }),
      ),
    );

    this.logger.debug(
      `Successfully loaded ${loaded.length} ${this.toolTarget} checks from ${paths.relativeDirPath}`,
    );
    return loaded;
  }

  /**
   * Implementation of abstract method from FeatureProcessor
   * Return the tool targets that this processor supports
   */
  static getToolTargets({
    global = false,
  }: {
    global?: boolean;
    includeSimulated?: boolean;
  } = {}): ToolTarget[] {
    if (global) {
      return [...checksProcessorToolTargetsGlobal];
    }
    return [...checksProcessorToolTargets];
  }

  // Checks have no simulated mode; declared for parity with the processor
  // registry surface, which reads getToolTargetsSimulated when present.
  static getToolTargetsSimulated(): ToolTarget[] {
    return [];
  }

  /**
   * Get the factory for a specific tool target.
   * This is a static version of the internal getFactory for external use.
   * @param target - The tool target. Must be a valid ChecksProcessorToolTarget.
   * @returns The factory for the target, or undefined if not found.
   */
  static getFactory(target: ToolTarget): ToolCheckFactory | undefined {
    const result = v.safeParse(ChecksProcessorToolTargetSchema, target);
    if (!result.success) {
      return undefined;
    }
    return toolCheckFactories.get(result.data);
  }
}
