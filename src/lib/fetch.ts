import { lstat, readdir, rm, rmdir, stat } from "node:fs/promises";
import { join, posix } from "node:path";

import { SKILL_FILE_NAME } from "../constants/general.js";
import {
  FEATURE_SOURCE_TREE_ENTRIES,
  FETCH_CONCURRENCY_LIMIT,
  formatMegabytes,
  MAX_FILE_SIZE,
  MAX_FILE_SIZE_MB,
  RULESYNC_RELATIVE_DIR_PATH,
} from "../constants/rulesync-paths.js";
import { ChecksProcessor } from "../features/checks/checks-processor.js";
import { CommandsProcessor } from "../features/commands/commands-processor.js";
import { HooksProcessor } from "../features/hooks/hooks-processor.js";
import { RulesyncHooks } from "../features/hooks/rulesync-hooks.js";
import { IgnoreProcessor } from "../features/ignore/ignore-processor.js";
import { McpProcessor } from "../features/mcp/mcp-processor.js";
import { RulesyncMcp } from "../features/mcp/rulesync-mcp.js";
import { RulesyncPermissions } from "../features/permissions/rulesync-permissions.js";
import { RulesProcessor } from "../features/rules/rules-processor.js";
import { SkillsProcessor } from "../features/skills/skills-processor.js";
import { SubagentsProcessor } from "../features/subagents/subagents-processor.js";
import { WORKFLOW_FILE_EXTENSION } from "../features/workflows/rulesync-workflow.js";
import { replaceWorkflowFileExtension } from "../features/workflows/tool-workflow.js";
import { WorkflowsProcessor } from "../features/workflows/workflows-processor.js";
import {
  groupSpellingsByCaseFoldedIdentity,
  sweepRefusalReason,
} from "../types/feature-processor.js";
import type { Feature } from "../types/features.js";
import { ALL_FEATURES } from "../types/features.js";
import type { FetchTarget } from "../types/fetch-targets.js";
import type {
  ConflictStrategy,
  FetchFileResult,
  FetchOptions,
  FetchSummary,
  GitHubFileEntry,
  ParsedSource,
} from "../types/fetch.js";
import { resolveToolTargetAlias } from "../types/tool-target-aliases.js";
import type { ToolTarget } from "../types/tool-targets.js";
import { caseFoldIdentity } from "../utils/case-fold-identity.js";
import { Semaphore } from "../utils/concurrency.js";
import { describeConfusableNames, readingFormOf } from "../utils/confusable-names.js";
import { quoteForLog, stripControlCharacters } from "../utils/control-characters.js";
import { formatError } from "../utils/error.js";
import {
  applyFileMode,
  assertLandingOutsideVcsMetadata,
  assertPathResolvesInsideRoot,
  checkPathTraversal,
  createTempDirectory,
  directoryExists,
  fileExists,
  isFileNotFoundError,
  isFileSystemError,
  removeTempDirectory,
  toPosixPath,
  writeFileBuffer,
  writeFileContent,
} from "../utils/file.js";
import type { Logger } from "../utils/logger.js";
import {
  classifyRemoteName,
  hasWindowsFoldableName,
  type UnsafeRemoteNameReason,
} from "../utils/remote-name.js";
import { getRulesyncSourceCandidates } from "../utils/rulesync-source-path.js";
import { GitHubClient, GitHubClientError, GitHubFileTooLargeError } from "./github-client.js";
import {
  isGitHubNotFoundError,
  getListedFileBuffer,
  getListedFileContent,
  listDirectoryRecursive,
  MAX_RECURSION_DEPTH,
  resolveExecutablePaths,
  withSemaphore,
} from "./github-utils.js";
import { isInteractiveTerminal, promptSkillSelection } from "./skill-prompt.js";
import { parseSource } from "./source-parser.js";

/**
 * Check if target is a tool target (not rulesync)
 */
function isToolTarget(target: FetchTarget): target is ToolTarget {
  return target !== "rulesync";
}

/**
 * Validate file size against maximum limit
 * @throws {GitHubClientError} If file size exceeds limit
 */
function validateFileSize(relativePath: string, size: number): void {
  if (size > MAX_FILE_SIZE) {
    throw new GitHubClientError(
      // The path comes from the remote repository, and this message is read in
      // a terminal, so it is quoted and stripped like every other remote path
      // this command prints.
      `File ${quoteForLog(relativePath)} exceeds maximum size limit (${formatMegabytes(size)}MB > ${MAX_FILE_SIZE_MB}MB)`,
    );
  }
}

/**
 * Result of feature conversion
 */
type FeatureConversionResult = {
  results: FetchFileResult[];
};

/**
 * Processor type for feature conversion
 */
type FeatureProcessor = {
  loadToolFiles(): Promise<unknown[]>;
  convertToolFilesToRulesyncFiles(
    toolFiles: unknown[],
  ): Promise<
    Array<{ getRelativeDirPath(): string; getRelativeFilePath(): string; getFileContent(): string }>
  >;
};

/**
 * Process feature conversion for a single feature type
 * @param processor - The processor to use for loading and converting files
 * @param outputDir - Output directory for converted files
 * @param outputRoot - Root every converted file must resolve inside
 * @returns The paths of converted files
 */
async function processFeatureConversion(params: {
  processor: FeatureProcessor;
  outputDir: string;
  outputRoot: string;
  conflictStrategy: ConflictStrategy;
  logger: Logger;
}): Promise<{ results: FetchFileResult[] }> {
  const { processor, outputDir, outputRoot, conflictStrategy, logger } = params;
  const results: FetchFileResult[] = [];

  const toolFiles = await processor.loadToolFiles();
  if (toolFiles.length === 0) {
    return { results: [] };
  }

  const rulesyncFiles = await processor.convertToolFilesToRulesyncFiles(toolFiles);
  const outputs = await Promise.all(
    rulesyncFiles.map(async (file) => {
      const convertedPath = join(file.getRelativeDirPath(), file.getRelativeFilePath());
      const relativePath = await resolveConvertedSingleFileDestination({ file, outputDir });
      return { file, convertedPath, relativePath, outputPath: join(outputDir, relativePath) };
    }),
  );
  // As in fetchFiles: refuse, before anything is written, an output whose
  // converted name leaves the output directory (a converted name can come from
  // remote content, e.g. a Hermes check `slug`), or that a symbolic link
  // already in the project leads outside the output root or into `.git/`.
  // Judged on the path written, after the mapping onto a local source above.
  for (const { relativePath, outputPath } of outputs) {
    checkPathTraversal({ relativePath, intendedRootDir: outputDir });
    await assertPathResolvesInsideRoot({ rootPath: outputRoot, targetPath: outputPath });
    await assertLandingOutsideVcsMetadata({ rootPath: outputRoot, targetPath: outputPath });
  }
  for (const { file, convertedPath, relativePath, outputPath } of outputs) {
    const exists = await fileExists(outputPath);
    if (exists && conflictStrategy === "skip") {
      logger.debug(`Skipping existing file: ${quoteForLog(relativePath)}`);
      results.push({ relativePath, status: "skipped" });
      continue;
    }
    if (relativePath !== convertedPath) {
      logger.info(
        `Writing converted ${quoteForLog(convertedPath)} to ${quoteForLog(relativePath)}, the local source in effect.`,
      );
    }
    await writeFileContent(outputPath, file.getFileContent());
    results.push({ relativePath, status: exists ? "overwritten" : "created" });
  }

  return { results };
}

/**
 * Convert fetched tool-specific files to rulesync format
 * @param tempDir - Temporary directory containing tool-specific files
 * @param outputDir - Output directory for rulesync files
 * @param outputRoot - Root every converted file must resolve inside
 * @param target - Tool target to convert from
 * @param features - Features to convert
 * @returns Number of converted files and their paths
 */
async function convertFetchedFilesToRulesync(params: {
  tempDir: string;
  outputDir: string;
  outputRoot: string;
  target: ToolTarget;
  features: Feature[];
  conflictStrategy: ConflictStrategy;
  logger: Logger;
}): Promise<FeatureConversionResult> {
  const { tempDir, outputDir, outputRoot, target, features, conflictStrategy, logger } = params;
  const results: FetchFileResult[] = [];

  // Feature conversion configurations
  // Each config defines how to get supported targets and create a processor
  const featureConfigs: Array<{
    feature: Feature;
    getTargets: () => ToolTarget[];
    createProcessor: () => FeatureProcessor;
  }> = [
    {
      feature: "rules",
      getTargets: () => RulesProcessor.getToolTargets({ global: false }),
      createProcessor: () =>
        new RulesProcessor({ outputRoot: tempDir, toolTarget: target, global: false, logger }),
    },
    {
      feature: "commands",
      getTargets: () =>
        CommandsProcessor.getToolTargets({ global: false, includeSimulated: false }),
      createProcessor: () =>
        new CommandsProcessor({ outputRoot: tempDir, toolTarget: target, global: false, logger }),
    },
    {
      feature: "subagents",
      getTargets: () =>
        SubagentsProcessor.getToolTargets({
          global: false,
          includeSimulated: false,
          importOnly: true,
        }),
      createProcessor: () =>
        new SubagentsProcessor({ outputRoot: tempDir, toolTarget: target, global: false, logger }),
    },
    {
      feature: "checks",
      getTargets: () => ChecksProcessor.getToolTargets({ global: false }),
      createProcessor: () =>
        new ChecksProcessor({ outputRoot: tempDir, toolTarget: target, global: false, logger }),
    },
    {
      feature: "workflows",
      getTargets: () => WorkflowsProcessor.getToolTargets({ global: false }),
      createProcessor: () =>
        new WorkflowsProcessor({ outputRoot: tempDir, toolTarget: target, global: false, logger }),
    },
    {
      feature: "ignore",
      getTargets: () => IgnoreProcessor.getToolTargets(),
      createProcessor: () =>
        new IgnoreProcessor({ outputRoot: tempDir, toolTarget: target, logger }),
    },
    {
      feature: "mcp",
      getTargets: () => McpProcessor.getToolTargets({ global: false }),
      createProcessor: () =>
        new McpProcessor({ outputRoot: tempDir, toolTarget: target, global: false, logger }),
    },
    {
      feature: "hooks",
      getTargets: () => HooksProcessor.getToolTargets({ global: false }),
      createProcessor: () =>
        new HooksProcessor({ outputRoot: tempDir, toolTarget: target, global: false, logger }),
    },
  ];

  // Process each feature using data-driven approach
  for (const config of featureConfigs) {
    if (!features.includes(config.feature)) {
      continue;
    }
    const supportedTargets = config.getTargets();
    if (!supportedTargets.includes(target)) {
      continue;
    }
    const processor = config.createProcessor();
    const result = await processFeatureConversion({
      processor,
      outputDir,
      outputRoot,
      conflictStrategy,
      logger,
    });
    results.push(...result.results);
  }

  // Skills conversion is not yet supported in fetch command
  // Note: Skills are more complex as they are directory-based.
  // Users can use the import command for skills conversion.
  if (features.includes("skills")) {
    logger.debug(
      "Skills conversion is not yet supported in fetch command. Use import command instead.",
    );
  }

  return { results };
}

/**
 * Resolve features from options, defaulting to skills and handling wildcard.
 */
function resolveFeatures(features?: string[]): Feature[] {
  if (features === undefined) {
    return ["skills"];
  }
  if (features.includes("*")) {
    return [...ALL_FEATURES];
  }
  return features.filter((f): f is Feature => ALL_FEATURES.includes(f as Feature));
}

/**
 * A file entry collected from feature directories
 */
type CollectedFile = {
  remotePath: string;
  relativePath: string;
  size: number;
};

/**
 * Everything one collection pass learned about the remote: the files it found,
 * and the directories it could not enumerate in full.
 */
type CollectedFeatureFiles = {
  files: CollectedFile[];
  incompleteRemoteDirs: Set<string>;
};

/**
 * How a collected file relates to the skills directory.
 *
 * - `non-skill` — outside skills/, or a flat file directly under it. Skills are
 *   directory-based (skills/<name>/SKILL.md), so such a file belongs to no
 *   skill and selection does not apply to it.
 * - `unsafe-name` — under a skills/ directory whose name cannot be written
 *   as the name it reads as. `reason: "hidden"` is a name that does not survive
 *   having its control characters and its invisible characters stripped, so it
 *   cannot be offered honestly. `reason: "foldable"` is a name Windows resolves
 *   to a different directory, so it cannot be written where it says. Neither is
 *   ever selectable.
 * - `skill` — belongs to the named skill.
 */
type SkillPathClass =
  | { readonly kind: "non-skill" }
  | {
      readonly kind: "unsafe-name";
      readonly raw: string;
      readonly display: string;
      readonly reason: UnsafeSkillNameReason;
    }
  | { readonly kind: "skill"; readonly name: string };

/** Why a skill directory name is turned away; see `SkillPathClass`. */
type UnsafeSkillNameReason = UnsafeRemoteNameReason;

/** Where a skill directory sits, under the output base path and in the remote. */
const SKILLS_DIR_NAME = "skills";
/** The same directory as the head of a POSIX path, for prefix comparisons. */
const SKILLS_DIR_PREFIX = `${SKILLS_DIR_NAME}/`;

/**
 * The one `non-skill` verdict, shared by every caller that reaches it. It is
 * frozen because it is shared: a verdict is a value, and one handed out this
 * many times must not be something a later caller can edit for the rest.
 */
const NON_SKILL_PATH: SkillPathClass = Object.freeze({ kind: "non-skill" });

/**
 * The first segment of a remote path, other than the skill directory itself,
 * that `hasWindowsFoldableName` turns away — or `undefined` when every one is
 * written where it says.
 *
 * The skill directory segment is left to `classifySkillPath`, which reports it
 * under its own reason so the warning can say that a whole skill was left out
 * rather than one file of it. Every other segment — a rules file, a directory
 * inside a skill, the file at the end — is checked here, since a fetched path
 * is written segment by segment and each one is a place Windows can fold.
 */
function findWindowsFoldableSegment(relativePath: string): string | undefined {
  const segments = relativePath.split("/");
  const isSkillPath = relativePath.startsWith(SKILLS_DIR_PREFIX) && segments.length >= 3;
  // A `.` or `..` segment ends in a dot too, but it is not a name Windows
  // folds: it is a path that walks out of the tree, which
  // `validateRemoteRelativePath` refuses outright rather than skips. A path
  // carrying one is left whole for that validator, whatever its other
  // segments look like, so that it is refused rather than quietly skipped.
  if (segments.some((segment) => segment === "." || segment === "..")) {
    return undefined;
  }
  return segments.find(
    (segment, index) => !(isSkillPath && index === 1) && hasWindowsFoldableName(segment),
  );
}

/**
 * Classify a collected file's path relative to the skills directory.
 *
 * A directory name is only usable when it is already free of characters that do
 * not show. Stripping them for display and then matching on the stripped form
 * would let a remote repository publish `skills/<U+200E>/` — invisible in the
 * prompt — or `skills/go<U+200E>od/`, which displays as an existing skill and
 * would ride along with it. The zero-width characters go with the control ones:
 * `skills/pd<U+200B>f/` is drawn exactly like `skills/pdf/`, and nothing later
 * in the prompt could tell the two apart. A name that draws as nothing but
 * blank space, or as nothing but marks with no letter to sit on, goes the same
 * way, since an empty row is no easier to pick out than an invisible one, and
 * so does a name that begins with a mark: it is drawn over whatever the
 * terminal printed before the name, and reads as the letters after it. Names
 * like that are reported as `unsafe-name` so callers can leave them out instead
 * of writing a skill the user never saw.
 *
 * What is not turned away is a zero-width joiner or variation selector standing
 * where its own script puts one: a Persian or Indic name is written with ZWNJ
 * in it and an emoji name is a chain of ZWJ, and both are ordinary names rather
 * than disguises. `hasDeceptiveHiddenCharacters` draws that line.
 *
 * A name Windows folds onto another — a trailing dot or ASCII space, the `NAME~1`
 * shape of a short name, or a reserved device name such as `NUL` — is turned
 * away as well, and for a reason of the same kind: it reads as one directory
 * and is written into another, or into no directory at all, so with the
 * default `--conflict overwrite` a remote `skills/deploy.` replaces the files
 * of a local `deploy` that the repository never published. Such a name is
 * reported as `unsafe-name` with its own reason, since it can be printed as it
 * is; `hasWindowsFoldableName` says which names those are. Only the skill
 * directory is judged here; the segments below it are turned away one file at
 * a time by `dropAmbiguousRemotePaths`, before this function sees the path.
 */
function classifySkillPath(relativePath: string): SkillPathClass {
  // Split on "/" alone. A remote path is POSIX, so a backslash in one is an
  // ordinary character in a name, and normalizing it to a separator first would
  // read `skills/other\evil/SKILL.md` as the skill `other` — handing the prune
  // below a directory this run never wrote.
  if (!relativePath.startsWith(SKILLS_DIR_PREFIX)) {
    return NON_SKILL_PATH;
  }
  const segments = relativePath.split("/");
  if (segments.length < 3) {
    return NON_SKILL_PATH;
  }
  const name = segments[1];
  if (name === undefined || name === "") {
    return NON_SKILL_PATH;
  }
  // Not one usable directory entry, so it names no skill and, above all, hands
  // the prune no directory to walk. Collection already turns such a path away
  // before it gets here; this keeps the function safe read on its own.
  if (name === "." || name === ".." || name.includes("\\")) {
    return NON_SKILL_PATH;
  }
  const verdict = classifyRemoteName(name);
  if (verdict.kind === "unsafe") {
    return { kind: "unsafe-name", raw: name, display: verdict.display, reason: verdict.reason };
  }
  return { kind: "skill", name };
}

/**
 * Refuse a remote path that walks out of where it is being written.
 *
 * A repository cannot hold a `.` or `..` path component, so a path carrying one
 * did not come from the repository's own tree and nothing legitimate is turned
 * away — while what it would decide is where a file lands, and above all what
 * the skill prune deletes: `skills/./SKILL.md` reads back as the skill `.`,
 * whose directory is the whole of `skills/`.
 */
function validateRemoteRelativePath(relativePath: string): void {
  const segments = relativePath.split("/");
  if (segments.some((segment) => segment === "." || segment === "..")) {
    throw new Error(
      `Unsafe path in the remote repository: ${quoteForLog(relativePath)}. A fetched path ` +
        `must be a plain POSIX path, without "." and ".." segments.`,
    );
  }
}

/** The characters a path segment means something else with on Windows. */
const AMBIGUOUS_PATH_CHARACTERS_PATTERN = /[\\:]/u;

/**
 * Keep only the files whose remote path means one local path.
 *
 * A remote path is POSIX, so a backslash or a colon in one is an ordinary
 * character in a name — but the local side is not always POSIX, and every layer
 * below reads such a name differently. `skills/a\b/SKILL.md` is one file in a
 * directory named `a\b` here and two directories deep on Windows. A colon is
 * worse: on Windows `skills/pdf::$INDEX_ALLOCATION` is not a directory of its
 * own at all but another way of writing `skills/pdf`, so a name carrying one
 * reads as a skill this run never fetched while the prune, comparing names,
 * sees two — and empties the one the user already had.
 *
 * A segment Windows folds onto another name — a trailing dot or ASCII space,
 * the `NAME~1` shape of a short name, a reserved device name — is the same
 * problem one level down: `skills/deploy/references/notes. ` is its own file
 * here and the existing `notes` on Windows, so under `--conflict overwrite` it
 * would replace a file the repository never published, and `scripts/nul.sh`
 * is not a file there at all. The skill directory segment is not judged here
 * but by `classifySkillPath`, which drops the whole skill under a warning of
 * its own; every other segment of every fetched path is judged here.
 *
 * A name nobody agrees on is worth far less than the rest of the fetch, so the
 * file is dropped and the run goes on.
 */
function dropAmbiguousRemotePaths(params: {
  files: CollectedFile[];
  incompleteRemoteDirs: Set<string>;
  logger: Logger;
}): CollectedFile[] {
  const { files, incompleteRemoteDirs, logger } = params;
  const kept: CollectedFile[] = [];
  for (const file of files) {
    let reason: string | undefined;
    if (AMBIGUOUS_PATH_CHARACTERS_PATTERN.test(file.relativePath)) {
      reason =
        `its path contains a backslash or a colon, which names one file on some systems and ` +
        `a directory, or part of another file, on others.`;
    } else {
      const foldable = findWindowsFoldableSegment(file.relativePath);
      if (foldable !== undefined) {
        // Quoted as it is: a trailing space is the whole reason the segment
        // was turned away, and bare it would not show.
        reason =
          `the path segment ${quoteForLog(foldable)} is one Windows resolves to a different ` +
          `name. A segment ending in a dot or an ASCII space, one shaped like a NAME~1 short ` +
          `name, or a reserved device name such as NUL or COM1 is written somewhere other than ` +
          `where it reads as there, so the file is not fetched on any platform.`;
      }
    }
    if (reason === undefined) {
      kept.push(file);
      continue;
    }
    // Dropping the file makes the fetched list smaller than the remote
    // directory it came from, and a prune reads that list as the whole of the
    // remote skill. The directory is recorded as incomplete for exactly the
    // reason a truncated listing is: a local file the remote still ships is no
    // longer distinguishable from one it dropped.
    incompleteRemoteDirs.add(posix.dirname(toPosixPath(file.remotePath)));
    logger.warn(`Skipping ${quoteForLog(file.remotePath)}: ${reason}`);
  }
  return kept;
}

/**
 * List unique skill names among collected files
 */
function listAvailableSkills(files: CollectedFile[]): string[] {
  const names = new Set<string>();
  for (const file of files) {
    const skill = classifySkillPath(file.relativePath);
    if (skill.kind === "skill") {
      names.add(skill.name);
    }
  }
  return [...names].toSorted();
}

/**
 * Validate the combination of skill selection options before any network call.
 * Fails fast when the skills feature is disabled or when --interactive cannot
 * show a prompt (no TTY).
 */
function validateSkillSelectionOptions(params: {
  requestedSkills: string[];
  interactive: boolean;
  enabledFeatures: Feature[];
}): void {
  const { requestedSkills, interactive, enabledFeatures } = params;

  if ((requestedSkills.length > 0 || interactive) && !enabledFeatures.includes("skills")) {
    throw new Error(
      "The --skills and --interactive options require the skills feature. " +
        "Add 'skills' to --features or omit --features to use the default.",
    );
  }

  if (interactive && !isInteractiveTerminal()) {
    throw new Error(
      "The --interactive option requires an interactive terminal (TTY). " +
        "Use --skills <names> to select skills non-interactively.",
    );
  }
}

/**
 * Source file names of the single-file features, in the order the loaders
 * pick them (recommended `.jsonc` first, then the legacy spellings).
 */
const SINGLE_FILE_FEATURE_CANDIDATES: readonly (readonly string[])[] = [
  RulesyncMcp.getSettablePaths(),
  RulesyncHooks.getSettablePaths(),
  RulesyncPermissions.getSettablePaths(),
].map((paths) =>
  getRulesyncSourceCandidates({ paths }).map((candidate) => candidate.relativeFilePath),
);

/**
 * The first of a feature's source `candidates` that exists in `dirPath`: the
 * one its loader reads.
 */
async function findSourceInEffect({
  candidates,
  dirPath,
}: {
  candidates: readonly string[];
  dirPath: string;
}): Promise<string | undefined> {
  for (const name of candidates) {
    if (await fileExists(join(dirPath, name))) {
      return name;
    }
  }
  return undefined;
}

/**
 * Where a converted single-file feature source (mcp, hooks) is written,
 * relative to `outputDir`: over the local source its loader reads, when one
 * exists, as {@link resolveSingleFileFeatureDestinations} does for a
 * rulesync-format fetch. A conversion always names its output with the
 * recommended spelling (`.rulesync/mcp.jsonc`), so writing it under that name
 * would put it beside a local legacy `mcp.json` and take over from it — under
 * `--conflict skip` too, whose existence check only looked at the converted
 * name.
 */
async function resolveConvertedSingleFileDestination({
  file,
  outputDir,
}: {
  file: { getRelativeDirPath(): string; getRelativeFilePath(): string };
  outputDir: string;
}): Promise<string> {
  const relativeDirPath = file.getRelativeDirPath();
  const fileName = file.getRelativeFilePath();
  const candidates =
    relativeDirPath === RULESYNC_RELATIVE_DIR_PATH
      ? SINGLE_FILE_FEATURE_CANDIDATES.find((names) => names.includes(fileName))
      : undefined;
  const inEffect =
    candidates === undefined
      ? undefined
      : await findSourceInEffect({ candidates, dirPath: join(outputDir, relativeDirPath) });
  return join(relativeDirPath, inEffect ?? fileName);
}

/**
 * Map each single-file feature (mcp, hooks, permissions) onto the one local
 * file its loader will actually read.
 *
 * A feature's source can live under several names, and the loader reads the
 * first that exists. Writing each remote file under its own name would let a
 * remote `hooks.jsonc` land next to a local `hooks.json` and silently take over
 * from it — even under `--conflict skip`, whose existence check only looked at
 * the remote's exact name. So per feature only the remote candidate the loader
 * would choose is fetched, and it is written over the local candidate already
 * in effect (under its remote name when there is none). The conflict check
 * that follows then sees that existing file.
 */
async function resolveSingleFileFeatureDestinations(params: {
  files: CollectedFile[];
  outputBasePath: string;
  logger: Logger;
}): Promise<CollectedFile[]> {
  const { files, outputBasePath, logger } = params;
  const replacements = new Map<CollectedFile, string | null>();

  for (const candidates of SINGLE_FILE_FEATURE_CANDIDATES) {
    const remote = files.filter((file) => candidates.includes(file.relativePath));
    const chosen = candidates
      .map((name) => remote.find((file) => file.relativePath === name))
      .find((file) => file !== undefined);
    if (chosen === undefined) continue;

    const destination =
      (await findSourceInEffect({ candidates, dirPath: outputBasePath })) ?? chosen.relativePath;

    for (const file of remote) {
      if (file !== chosen) {
        logger.info(
          `Not fetching ${quoteForLog(file.relativePath)}: ${quoteForLog(chosen.relativePath)} takes precedence.`,
        );
        replacements.set(file, null);
      }
    }
    if (destination !== chosen.relativePath) {
      logger.info(
        `Writing remote ${quoteForLog(chosen.relativePath)} to ${quoteForLog(destination)}, the local source in effect.`,
      );
      replacements.set(chosen, destination);
    }
  }

  return files.flatMap((file) => {
    const replacement = replacements.get(file);
    if (replacement === undefined) return [file];
    if (replacement === null) return [];
    return [{ ...file, relativePath: replacement }];
  });
}

/**
 * Narrow collected skill files to a selection, either from the --skills option
 * or via an interactive checkbox prompt (--interactive).
 * Files outside the skills directory pass through untouched.
 */
async function applySkillSelection(params: {
  files: CollectedFile[];
  requestedSkills: string[];
  interactive: boolean;
  outputBasePath: string;
  logger: Logger;
}): Promise<CollectedFile[]> {
  const { files, requestedSkills, interactive, outputBasePath, logger } = params;

  // Without --skills and without --interactive there is no selection to apply:
  // every skill the repository publishes is fetched. The unsafe names are still
  // dropped on that path, because writing one would put a directory on disk
  // that no line of the summary can tell apart from the name it imitates — or,
  // for a name Windows folds, would write into a directory the summary does
  // not name at all.
  const selectsEverything = requestedSkills.length === 0 && !interactive;

  const availableSkills = listAvailableSkills(files);
  // Read before anything is written, so the comparison is against the skills
  // the user had rather than against the ones this run is about to add.
  const localSkillNames = await localSkillNamesToCompare({
    outputBasePath,
    localNames: await readSkillRootNames(outputBasePath),
    listedNames: availableSkills,
  });

  let selectedSkills: string[] = [];
  if (!selectsEverything) {
    if (requestedSkills.length > 0) {
      const unknownSkills = requestedSkills.filter((name) => !availableSkills.includes(name));
      if (unknownSkills.length > 0) {
        // Both sides are quoted: the requested names came from the command line
        // and the available ones from the remote repository, and a name holding
        // a comma would otherwise read as two.
        const availableText =
          availableSkills.length > 0
            ? availableSkills.map((name) => JSON.stringify(name)).join(", ")
            : "(no skills found)";
        throw new Error(
          `Unknown skill(s): ${unknownSkills.map((name) => JSON.stringify(name)).join(", ")}. ` +
            `Available skills: ${availableText}`,
        );
      }
    }

    selectedSkills = requestedSkills;
    if (interactive) {
      if (availableSkills.length === 0) {
        logger.warn("No skills found in the source repository to select from.");
        selectedSkills = [];
      } else {
        selectedSkills = await promptSkillSelection({
          availableSkills,
          preselectedSkills: requestedSkills,
          localSkillNames,
        });
        if (selectedSkills.length === 0) {
          logger.warn("No skills were selected in the interactive prompt; skipping all skills.");
        }
      }
    }
  }

  const selectedSet = new Set(selectedSkills);
  const droppedHiddenNames = new Map<string, string>();
  const droppedFoldableNames = new Map<string, string>();
  const selected = files.filter((file) => {
    const skill = classifySkillPath(file.relativePath);
    if (skill.kind === "non-skill") {
      return true;
    }
    // A name the prompt could not show truthfully, or could not write where
    // it says, was never on offer, so it cannot have been selected. Dropping
    // it keeps the guarantee the selection makes: only skills the user saw and
    // picked are written, and each lands in the directory it names.
    if (skill.kind === "unsafe-name") {
      // Keyed by the raw name so two directories that both strip down to
      // nothing still count as two.
      const dropped = skill.reason === "hidden" ? droppedHiddenNames : droppedFoldableNames;
      dropped.set(skill.raw, skill.display);
      return false;
    }
    return selectsEverything || selectedSet.has(skill.name);
  });

  if (droppedHiddenNames.size > 0) {
    logger.warn(formatDroppedSkillsWarning(droppedHiddenNames));
  }
  if (droppedFoldableNames.size > 0) {
    logger.warn(formatFoldableSkillsWarning(droppedFoldableNames));
  }

  // The prompt says this in the row itself, so it is said here only when there
  // was no prompt. Without it the whole check would live on the one path a
  // scripted fetch never takes, and a name written to look like another would
  // be written to disk with nothing said about it at all.
  if (!interactive) {
    const confusable = formatConfusableSkillsWarning({
      fetched: listAvailableSkills(selected),
      available: availableSkills,
      localSkillNames,
    });
    if (confusable !== undefined) {
      logger.warn(confusable);
    }
  }

  return selected;
}

/**
 * How many skill names a single warning line spells out before counting the
 * rest, shared by every warning that lists them.
 *
 * How many directories a repository publishes is the repository's choice, and a
 * warning that scrolls the screen is a warning nobody reads.
 */
const MAX_LISTED_SKILL_NAMES = 10;

/**
 * Spell out the first of `items` and count the rest, so that the cap and the
 * way the remainder is worded are the same in every warning that lists names.
 */
function formatCappedList(params: { items: string[]; separator: string }): string {
  const { items, separator } = params;
  const listed = items.slice(0, MAX_LISTED_SKILL_NAMES);
  const remaining = items.length - listed.length;
  return `${listed.join(separator)}${remaining > 0 ? `${separator}and ${remaining} more` : ""}`;
}

/**
 * Say which of the fetched skill names may be taken for another, or `undefined`
 * when none of them may be.
 *
 * The same notes the interactive prompt puts beside a row, for the runs that
 * have no prompt to put them beside — judged the way the prompt judges them,
 * against every name the repository publishes and every skill already in the
 * output directory, rather than against the few a `--skills` run picked out of
 * them. It changes nothing about what is fetched: a name that reads like
 * another is still a name the user asked for, on a path where there is nobody
 * to ask.
 */
function formatConfusableSkillsWarning(params: {
  fetched: string[];
  available: string[];
  localSkillNames: string[];
}): string | undefined {
  const { fetched, available, localSkillNames } = params;
  // Judged against everything the repository publishes, listed for what this
  // run writes. A name is confusable with another name, and the other one need
  // not have been selected: `--skills c0py` fetches one directory, and that the
  // repository also publishes `copy` is exactly what the user has to be told.
  const fetchedNames = new Set(fetched);
  const notes = new Map(
    [...describeConfusableNames({ names: available, localNames: localSkillNames })].filter(
      ([name]) => fetchedNames.has(name),
    ),
  );
  if (notes.size === 0) {
    return undefined;
  }
  const described = [...notes]
    .toSorted(([a], [b]) => (a < b ? -1 : 1))
    .map(([name, note]) => `${quoteForLog(name)} (${note})`);
  return (
    `Some fetched skill names may not be told apart on sight from what they appear to be \u2014 ` +
    `from another name the source repository publishes, which this run may not have fetched, ` +
    `from a skill already in the output directory, or from the plainer name the row itself ` +
    `reads as: ` +
    `${formatCappedList({ items: described, separator: "; " })}. ` +
    `Check that each is the skill you meant to fetch.`
  );
}

/**
 * Describe the skill directories dropped for having hidden characters in their
 * name, keyed raw name to stripped name.
 *
 * "Hidden" covers both halves of the drop: the control characters, which forge
 * and reorder what is printed, and the zero-width ones, which show nothing at
 * all. The stripped form is all there is to show — the raw name cannot be
 * printed as it is, which is the whole reason the directory was dropped — and
 * it can be empty or read exactly like a skill the user did fetch. So a name
 * that survives stripping is quoted, to mark it as the sanitized form rather
 * than a claim about what was skipped, and a name that does not survive is
 * counted instead of printed. The list is capped, as every list of names here
 * is.
 */
function formatDroppedSkillsWarning(droppedUnsafeNames: ReadonlyMap<string, string>): string {
  const displays = [...droppedUnsafeNames.values()];
  // Deduplicated, because two raw names can strip down to the same text and
  // listing it twice reads as a rendering bug. The count above stays keyed on
  // the raw names, so it still says how many directories were dropped.
  const printable = [...new Set(displays.filter((display) => display !== ""))].toSorted();
  const shown = formatCappedList({
    items: printable.map((display) => JSON.stringify(display)),
    separator: ", ",
  });
  const unprintable = displays.filter((display) => display === "").length;

  const plural = droppedUnsafeNames.size !== 1;
  const lead =
    `Skipping ${plural ? `${droppedUnsafeNames.size} skill directories whose names contain` : "one skill directory whose name contains"} ` +
    `hidden characters. Such a name cannot be shown truthfully, so it is neither offered for ` +
    `selection nor fetched.`;

  if (printable.length === 0) {
    return (
      `${lead} Nothing is left of ${plural ? "those names" : "the name"} once the hidden ` +
      `characters are removed, so there is nothing to show here.`
    );
  }

  return (
    `${lead} Shown here with the hidden characters removed, which is why a name may look ` +
    `like one you did select: ${shown}` +
    `${unprintable > 0 ? `, plus ${unprintable} with nothing left once they are removed` : ""}.`
  );
}

/**
 * Describe the skill directories dropped for having a name Windows resolves
 * to a different directory, keyed raw name to stripped name.
 *
 * These names passed the hidden-character check, so the stripped form is the
 * name as it reads and is safe to print. It is still quoted: a trailing space
 * is the whole reason one of these was dropped, and bare it would not show. The
 * list is capped, as every list of names here is.
 */
function formatFoldableSkillsWarning(droppedFoldableNames: ReadonlyMap<string, string>): string {
  const shown = formatCappedList({
    items: [...droppedFoldableNames.values()].toSorted().map((display) => JSON.stringify(display)),
    separator: ", ",
  });
  const plural = droppedFoldableNames.size !== 1;
  return (
    `Skipping ${plural ? `${droppedFoldableNames.size} skill directories whose names Windows resolves` : "one skill directory whose name Windows resolves"} ` +
    `to a different directory: ${shown}. A name ending in a dot or an ASCII space, one shaped like ` +
    `a NAME~1 short name, or a reserved device name such as NUL or COM1 is written into a ` +
    `directory other than the one it reads as there, or into none at all, so it is neither ` +
    `offered for selection nor fetched, on any platform.`
  );
}

/**
 * The names the local skills directory holds, or none when it is not there.
 *
 * Read only to compare names against each other: what is on disk is how a
 * case-insensitive filesystem shows itself, since a write to `skills/PDF` lands
 * in an existing `skills/pdf` and leaves the old name behind in the listing.
 *
 * Read twice per fetch, and the two readings are of different moments on
 * purpose: the comparison reads before anything is written, so that it sees the
 * skills the user already had rather than the ones this run is adding, and the
 * prune reads after the writes, so that it sees what the run left behind.
 *
 * A symlink standing where a skill directory would be counts as one. `readdir`
 * reports the link rather than what it points at, and a skill kept as a link
 * into a shared tree — an ordinary arrangement in a monorepo — is a skill the
 * user has. The link is counted without asking what is behind it, so a link to
 * a file is counted too: both callers only ever read the names, and a name too
 * many can only make the comparison mention a pair it need not have, or keep
 * the prune from deleting something. Nothing here follows a link, and the prune
 * walk's own guard is what keeps a delete from reaching through one.
 */
async function readSkillRootNames(outputBasePath: string): Promise<string[]> {
  try {
    const entries = await readdir(join(outputBasePath, SKILLS_DIR_NAME), {
      withFileTypes: true,
    });
    // Directories and every symlink, whatever it points at: nothing here
    // follows a link, so what is behind one cannot be asked about, and a name
    // counted that turns out to be a link to a file only ever makes the
    // comparison say more than it had to. Sorted so that the one of these names
    // a run reports — the prune's variant warning below picks the first that
    // matches — is the same name on every filesystem.
    return entries
      .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
      .map((entry) => entry.name)
      .toSorted();
  } catch {
    // No skills directory, or one that cannot be read: nothing to compare
    // against, and a prune that cannot read the tree fails on its
    // own terms below rather than being stopped short here.
    return [];
  }
}

/**
 * The local skill names an incoming listing is worth being compared against.
 *
 * A name the fetch would write into is the skill being refreshed rather than
 * one imitating it, and marking it would put a note on a row that is doing
 * exactly what the user asked. An identical spelling is that case and
 * `describeConfusableNames` drops it on its own. The spellings that differ only
 * in case, or only in how the name is composed in Unicode, are the ones no
 * comparison of names can settle: `skills/PDF` is `skills/pdf` on macOS and
 * Windows and a second directory on Linux, so the same pair is a quiet refresh
 * on one machine and two directories that read alike on another.
 *
 * So the filesystem is asked, once per ambiguous pair. A listed name that is
 * absent from the listing but resolves to a directory anyway is a name this
 * filesystem folds onto one of the entries, and the local name it folds onto is
 * dropped; where it resolves to nothing, the two are separate directories and
 * the local name stays in the comparison. Dropping it also asks that the two
 * read alike, so that a local name a second entry imitates keeps its place on
 * the comparison even while the first entry refreshes it. That the listed name comes from the
 * remote repository is safe to join here without a further check: it case-folds
 * onto a name `readdir` returned, and no separator survives being folded into
 * one that holds none.
 */
async function localSkillNamesToCompare(params: {
  outputBasePath: string;
  localNames: string[];
  listedNames: string[];
}): Promise<string[]> {
  const { outputBasePath, localNames, listedNames } = params;
  const localSpellings = new Set(localNames);
  const listedByIdentity = groupSpellingsByCaseFoldedIdentity(listedNames);

  const kept: string[] = [];
  for (const localName of localNames) {
    // Only the spellings that differ: an identical one is the refresh case, and
    // it is the listing's own business rather than the filesystem's.
    const localReading = readingFormOf(localName);
    const twins = (listedByIdentity.get(caseFoldIdentity(localName)) ?? []).filter(
      (name) =>
        name !== localName &&
        // A twin that is on the local listing too is a directory of its own, so
        // it says nothing about what this name folds onto.
        !localSpellings.has(name) &&
        // And it has to read alike as well as fold alike, or dropping the local
        // name would hide more than the refresh: `API` folds onto a listed
        // `api`, but it reads as `APl`, so a listing that also carried `AP1`
        // would lose the only name that name imitates. Where the two forms
        // agree — `pdf` beside `PDF`, a composed name beside its decomposed
        // spelling — the local name has nothing left to say that the twin does
        // not say in its place.
        readingFormOf(name) === localReading,
    );
    // One at a time and stopping at the first yes: a listing is free to hold
    // thousands of spellings of one name, and the first that resolves settles
    // the question for all of them.
    let folded = false;
    for (const twin of twins) {
      if (await directoryExists(join(outputBasePath, SKILLS_DIR_NAME, twin))) {
        folded = true;
        break;
      }
    }
    if (!folded) {
      kept.push(localName);
    }
  }
  return kept;
}

/**
 * Whether the set holds `root` itself or anything beneath it. Both sides are
 * POSIX paths, so a plain prefix comparison is enough.
 */
function hasPathAtOrUnder(paths: ReadonlySet<string>, root: string): boolean {
  if (paths.has(root)) {
    return true;
  }
  const prefix = `${root}/`;
  for (const path of paths) {
    if (path.startsWith(prefix)) {
      return true;
    }
  }
  return false;
}

/**
 * Identify a local path by the file it actually is, rather than by the name it
 * is reached through.
 *
 * The names in the fetched list are the remote spellings, and the local
 * filesystem may hold the same file under a different one: macOS stores a name
 * in NFD and answers to NFC, and it — like Windows — treats two spellings that
 * differ only in case as one file. Writing the remote `Scripts/Ref.md` onto a
 * local `scripts/ref.md` updates that one file and leaves both names as they
 * were, so going by name alone would delete what this run just fetched.
 *
 * The numbers are read as bigints: Windows file ids take 64 bits, and two files
 * made one after the other often have ids that are the same once rounded to a
 * double, so a stale file next to a fetched one would pass for it and be kept.
 *
 * `undefined` for a path that is not there, or that cannot be stat'ed.
 */
async function fileIdentity(
  path: string,
  options?: { follow?: boolean },
): Promise<string | undefined> {
  const read = options?.follow === true ? stat : lstat;
  const stats = await read(path, { bigint: true }).catch((error: unknown) => {
    // A path that is not there, and a link that leads nowhere or back to
    // itself, have no identity to compare — that is an answer. A permission or
    // I/O error is not: reporting it as "no identity" would send a file this
    // run just fetched to be deleted, so it is raised instead.
    if (isFileNotFoundError(error) || isSymbolicLinkLoopError(error)) {
      return undefined;
    }
    throw error;
  });
  return stats === undefined ? undefined : `${stats.dev}:${stats.ino}`;
}

/**
 * The identity of everything this run wrote inside a skill directory — each
 * file, and each directory on the way to it — as the filesystem sees it.
 *
 * Links are followed, so a path written through a symbolic link is recorded as
 * what the write actually landed on, which is what the prune finds when it
 * follows the same link. The directories are in here for the links among them:
 * a link standing in for a directory the fetch wrote through has the identity
 * of the directory it points at, and nothing else would recognize it.
 *
 * Only skill paths are looked at. They are the only ones a prune ever weighs,
 * and the rest of a fetch can be thousands of files.
 */
async function collectFetchedIds(params: {
  outputBasePath: string;
  fetchedFiles: CollectedFile[];
}): Promise<Set<string>> {
  const { outputBasePath, fetchedFiles } = params;

  const paths = new Set<string>();
  for (const file of fetchedFiles) {
    const relativePath = toPosixPath(file.relativePath);
    if (classifySkillPath(relativePath).kind !== "skill") {
      continue;
    }
    // Up to but not into `skills/`, which is shared by every skill and is not
    // something this run can claim to have written.
    for (
      let current = relativePath;
      current.split("/").length > 2;
      current = posix.dirname(current)
    ) {
      paths.add(current);
    }
  }

  const semaphore = new Semaphore(FETCH_CONCURRENCY_LIMIT);
  const ids = await Promise.all(
    [...paths].map((relativePath) =>
      withSemaphore(semaphore, () =>
        fileIdentity(join(outputBasePath, relativePath), { follow: true }),
      ),
    ),
  );
  return new Set(ids.filter((id) => id !== undefined));
}

/**
 * Whether the link is one the fetch wrote through, and so has to be left
 * exactly as it is — including anything stale behind it, since its target is
 * somewhere this prune has no business walking.
 *
 * It counts as written through when the write resolved to what stands behind
 * it, which is a file for a link to a file and a directory for a link standing
 * in for one, or when the fetched list names the link itself or something under
 * it.
 */
async function isFetchedSymbolicLink(params: {
  entryPath: string;
  entryRelativePath: string;
  fetchedPaths: ReadonlySet<string>;
  fetchedIds: ReadonlySet<string>;
}): Promise<boolean> {
  const { entryPath, entryRelativePath, fetchedPaths, fetchedIds } = params;
  const targetId = await fileIdentity(entryPath, { follow: true });
  return (
    (targetId !== undefined && fetchedIds.has(targetId)) ||
    hasPathAtOrUnder(fetchedPaths, entryRelativePath)
  );
}

/**
 * What a prune pass left behind in one directory.
 *
 * `missing` and `emptied` are kept apart so the caller only removes a directory
 * it has just emptied itself, and never one that disappeared underneath the
 * walk.
 */
type PruneOutcome = "missing" | "kept" | "emptied";

/**
 * Walk one directory, deleting every entry the remote no longer has.
 *
 * Returns whether anything survived, so the caller can drop a directory that
 * pruning emptied.
 */
async function pruneDirectory(params: {
  outputBasePath: string;
  relativeDirPath: string;
  fetchedPaths: ReadonlySet<string>;
  fetchedIds: ReadonlySet<string>;
  deleted: FetchFileResult[];
  depth?: number;
  logger: Logger;
}): Promise<PruneOutcome> {
  const {
    outputBasePath,
    relativeDirPath,
    fetchedPaths,
    fetchedIds,
    deleted,
    depth = 0,
    logger,
  } = params;
  const dirPath = join(outputBasePath, relativeDirPath);

  if (depth > MAX_RECURSION_DEPTH) {
    // A local walk needs a ceiling of its own, and this is the remote walk's
    // number reused rather than a second one to keep in step. The two count
    // from different roots, so it is not the same ceiling — only one deep
    // enough that a fetched tree stays well inside it, since the remote walk
    // fails outright rather than truncating when it runs past its own.
    logger.warn(
      `Not pruning below ${quoteForLog(relativeDirPath)}: it is ` +
        `more than ${MAX_RECURSION_DEPTH} directories deep.`,
    );
    return "kept";
  }

  // `readdir` resolves the path it is handed, unlike the entries it reports, so
  // a directory that is a symbolic link would have this walk deleting files
  // wherever the link points. The entry loop below already refuses to descend
  // into one; this catches the skill directory the walk starts at, and a
  // directory swapped for a link between the two reads.
  if (await isSymbolicLink(dirPath)) {
    logger.warn(
      `Not pruning ${quoteForLog(relativeDirPath)}: it is a ` +
        `symbolic link, and its target is outside what this fetch may delete from. Remove ` +
        `unwanted files by hand.`,
    );
    return "kept";
  }

  let entries;
  try {
    entries = await readdir(dirPath, { withFileTypes: true });
  } catch (error) {
    // Nothing local under this skill yet — every file was created a moment ago,
    // so there is nothing that could have gone stale.
    if (isFileNotFoundError(error)) {
      return "missing";
    }
    throw error;
  }

  let survivors = 0;

  for (const entry of entries) {
    const entryRelativePath = posix.join(relativeDirPath, entry.name);
    const entryPath = join(dirPath, entry.name);

    // `readdir` reports link entries as links rather than as what they point
    // at, so a symbolic link here is unlinked, never walked and never resolved:
    // one aimed outside the output directory can only ever lose the link.
    if (entry.isSymbolicLink()) {
      if (await isFetchedSymbolicLink({ entryPath, entryRelativePath, fetchedPaths, fetchedIds })) {
        survivors++;
        continue;
      }
      await rm(entryPath, { force: true });
      deleted.push({ relativePath: entryRelativePath, status: "deleted" });
      logger.debug(`Deleted stale skill entry: ${quoteForLog(entryRelativePath)}`);
      continue;
    }

    if (entry.isDirectory()) {
      const outcome = await pruneDirectory({
        outputBasePath,
        relativeDirPath: entryRelativePath,
        fetchedPaths,
        fetchedIds,
        deleted,
        depth: depth + 1,
        logger,
      });
      if (outcome === "kept") {
        survivors++;
        continue;
      }
      if (outcome === "missing") {
        // It vanished between the two reads. Nothing is left to remove, and
        // nothing was removed here, so it is not reported either.
        continue;
      }
      // The remote skill has no directory here any more, so the directory goes
      // too. It is reported under its own name, with a trailing slash, because
      // removing it deletes a local path in its own right.
      try {
        await rmdir(entryPath);
      } catch (error) {
        // Something appeared in it, or it went away, between emptying it and
        // removing it. Either way there is nothing here left to report.
        if (isFileNotFoundError(error) || isDirectoryNotEmptyError(error)) {
          survivors++;
          continue;
        }
        throw error;
      }
      deleted.push({ relativePath: `${entryRelativePath}/`, status: "deleted" });
      logger.debug(`Removed stale skill directory: ${quoteForLog(entryRelativePath)}`);
      continue;
    }

    // The name is checked first because it settles the ordinary case without
    // touching the disk; identity covers the spellings the filesystem keeps to
    // itself, including the ones in the directory names on the way here.
    if (fetchedPaths.has(entryRelativePath)) {
      survivors++;
      continue;
    }

    const entryId = await fileIdentity(entryPath);
    if (entryId !== undefined && fetchedIds.has(entryId)) {
      survivors++;
      continue;
    }

    await rm(entryPath, { force: true });
    deleted.push({ relativePath: entryRelativePath, status: "deleted" });
    logger.debug(`Deleted stale skill file: ${quoteForLog(entryRelativePath)}`);
  }

  return survivors > 0 ? "kept" : "emptied";
}

/**
 * Run the skill prune when the options ask for it.
 *
 * `--conflict skip` says to leave existing local files alone, so pruning them
 * would contradict the flag the user just passed. It also skipped writing them,
 * which means the local copies are not this run's output and cannot be judged
 * against the remote list.
 */
async function maybePruneStaleSkillFiles(params: {
  prune: boolean;
  conflictStrategy: ConflictStrategy;
  outputRoot: string;
  outputBasePath: string;
  fetchedFiles: CollectedFile[];
  incompleteRemoteDirs: ReadonlySet<string>;
  logger: Logger;
}): Promise<FetchFileResult[]> {
  const {
    prune,
    conflictStrategy,
    outputRoot,
    outputBasePath,
    fetchedFiles,
    incompleteRemoteDirs,
    logger,
  } = params;

  if (!prune) {
    logger.debug("Skipping the skill prune: --no-prune was given.");
    return [];
  }

  if (conflictStrategy === "skip") {
    logger.debug("Skipping the skill prune: --conflict skip keeps existing local files.");
    return [];
  }

  return pruneStaleSkillFiles({
    outputRoot,
    outputBasePath,
    fetchedFiles,
    incompleteRemoteDirs,
    logger,
  });
}

/**
 * The remote path of the skill directory a fetched file belongs to.
 *
 * A collected file's `relativePath` is its `remotePath` with the fetch's base
 * path cut off the front, so the base path is recovered by removing that suffix
 * and put back in front of the skill directory.
 *
 * `undefined` when the two paths do not line up that way after all. The result
 * is only ever used to look the directory up among the ones whose listing came
 * back incomplete, so a guess here would be a guess about whether deleting is
 * safe — and the caller answers that with "no".
 */
function remoteSkillDirPath(params: {
  file: CollectedFile;
  localSkillDir: string;
}): string | undefined {
  const { file, localSkillDir } = params;
  const remotePath = toPosixPath(file.remotePath);
  const relativePath = toPosixPath(file.relativePath);
  if (!remotePath.endsWith(relativePath)) {
    return undefined;
  }
  const basePrefix = remotePath.slice(0, remotePath.length - relativePath.length);
  return `${basePrefix}${localSkillDir}`;
}

/**
 * Delete local files inside the skill directories this run fetched that the
 * remote does not have.
 *
 * A skill is a directory, not a single file, so an additive fetch leaves a
 * mixture: the files upstream still ships, plus the ones it renamed or dropped.
 * Agents read whatever is in the directory, so an orphaned reference keeps
 * steering them long after upstream removed it — which is why the remote skill
 * is treated as the source of truth here.
 *
 * Only the `skills/<name>/` directories this run actually wrote are walked. A
 * skill left out by `--skills` or `--interactive`, the other features, and
 * everything else under the output directory are never touched.
 */
async function pruneStaleSkillFiles(params: {
  outputRoot: string;
  outputBasePath: string;
  fetchedFiles: CollectedFile[];
  incompleteRemoteDirs: ReadonlySet<string>;
  logger: Logger;
}): Promise<FetchFileResult[]> {
  const { outputRoot, outputBasePath, fetchedFiles, incompleteRemoteDirs, logger } = params;

  const fetchedPaths = new Set(fetchedFiles.map((file) => toPosixPath(file.relativePath)));
  const fetchedIds = await collectFetchedIds({ outputBasePath, fetchedFiles });
  // Local skill directory -> the remote directory it was fetched from, so an
  // incomplete listing can be matched back to the skill it would misjudge.
  // `undefined` where that directory could not be worked out.
  const skillDirs = new Map<string, string | undefined>();
  for (const file of fetchedFiles) {
    const skill = classifySkillPath(file.relativePath);
    if (skill.kind !== "skill") {
      continue;
    }
    const localSkillDir = `${SKILLS_DIR_PREFIX}${skill.name}`;
    if (!skillDirs.has(localSkillDir)) {
      skillDirs.set(localSkillDir, remoteSkillDirPath({ file, localSkillDir }));
    }
  }

  const localSkillNames = await readSkillRootNames(outputBasePath);

  const deleted: FetchFileResult[] = [];
  for (const [skillDir, remoteDir] of [...skillDirs].toSorted(([a], [b]) => (a < b ? -1 : 1))) {
    // Deleting is only safe while the fetched file list is the whole remote
    // skill. Once GitHub has truncated a listing, or it held an entry kind the
    // walk cannot fetch, a local file that is still upstream is indistinguishable
    // from one upstream dropped — so nothing here is judged stale.
    if (remoteDir === undefined) {
      logger.warn(
        `Not pruning ${quoteForLog(skillDir)}: the remote ` +
          `directory it was fetched from could not be worked out, so there is nothing to judge ` +
          `the local files against. Remove unwanted files by hand.`,
      );
      continue;
    }

    if (hasPathAtOrUnder(incompleteRemoteDirs, remoteDir)) {
      logger.warn(
        `Not pruning ${quoteForLog(skillDir)}: the remote listing ` +
          `for it came back incomplete, so a stale local file cannot be told apart from one the ` +
          `listing left out. Remove unwanted files by hand.`,
      );
      continue;
    }

    // A name Windows folds onto another directory — a trailing dot or ASCII
    // space, the `NAME~1` shape of a short name, or a reserved device name —
    // is turned away by `classifySkillPath` before anything is written, so no
    // such directory reaches this loop through the fetched files. For a
    // fetched name this branch is dead by construction: the name already
    // passed the same predicate, so nothing between the two checks can make
    // it match. Only the predicate's own tests exercise it. The guard stays as
    // a backstop for the same reason it was written: the write and the prune
    // would agree with each other and disagree with the summary, which would
    // then name a directory other than the one it emptied. Nothing reaches
    // outside the output directory either way, but a deletion record that
    // names the wrong directory is not one worth keeping.
    // Only the skill root is guarded. A remote `skills/a/bar./x.md` never
    // gets this far: `dropAmbiguousRemotePaths` turns the file away and marks
    // the skill's remote directory incomplete, which the check above honors.
    const skillName = skillDir.slice(SKILLS_DIR_PREFIX.length);
    if (hasWindowsFoldableName(skillName)) {
      logger.warn(
        `Not pruning ${quoteForLog(skillDir)}: its name is one ` +
          `some systems resolve to a different directory, so it may not be the directory this ` +
          `name reads as. Remove unwanted files by hand.`,
      );
      continue;
    }

    // The same class of problem, reached by case or by how the name is spelled
    // in Unicode rather than by punctuation. macOS and Windows resolve
    // `skills/PDF` to an existing `skills/pdf`, and macOS resolves a name
    // written with a combining accent to the same directory as one written with
    // the composed letter — so a remote skill named for such a variant of a
    // local one writes into that directory, and a prune of it would judge the
    // local skill's own files stale and delete them. Two entries that differ
    // only this way cannot both be on a filesystem that folds them, so a
    // listing that holds both says this one does not fold them; the guard is
    // not gated on that, for the reason the guard above is not gated on the
    // platform either. That also covers the twin this same fetch wrote: a
    // remote free to publish `pdf` and `PDF` is free to publish them so that
    // one lands inside the other, where a prune walking the pair by name would
    // delete files the other half of the fetch had just written.
    // `caseFoldIdentity` is the form the rest of the tool compares skill names
    // in: the case dropped, since macOS and Windows ignore it, and the
    // composition normalized, since macOS stores a name decomposed and hands
    // back whichever form was written first.
    const foldedSkillName = caseFoldIdentity(skillName);
    const variant = localSkillNames.find(
      (entry) => entry !== skillName && caseFoldIdentity(entry) === foldedSkillName,
    );
    if (variant !== undefined) {
      logger.warn(
        `Not pruning ${quoteForLog(skillDir)}: ` +
          `${quoteForLog(`${SKILLS_DIR_PREFIX}${variant}`)} is also ` +
          `there and differs only in ways some filesystems ignore, so this name may not be the ` +
          `directory it reads as. Remove unwanted files by hand.`,
      );
      continue;
    }

    // A cheap re-assertion of the guard the writes went through: the directory
    // name comes from the remote repository. It is lexical only, which is why
    // the link check below has to follow it.
    checkPathTraversal({ relativePath: skillDir, intendedRootDir: outputBasePath });

    // The walk refuses a skill directory that is a link, but not a link further
    // up: a committed `.rulesync -> .` or `.rulesync/skills -> ..` would have it
    // deleting untracked files elsewhere in the project. Any link on the way is
    // refused, as the generate sweep does at project scope.
    const sweepRefusal = await sweepRefusalReason({
      rootPath: outputRoot,
      dirPath: join(outputBasePath, skillDir),
      allowInRootLinks: false,
    });
    if (sweepRefusal !== null) {
      logger.warn(
        `Not pruning ${quoteForLog(skillDir)}: ${sweepRefusal}. Remove unwanted files by hand.`,
      );
      continue;
    }

    try {
      await pruneDirectory({
        outputBasePath,
        relativeDirPath: skillDir,
        fetchedPaths,
        fetchedIds,
        deleted,
        logger,
      });
    } catch (error) {
      // The files are already written; only the tidying up failed. A directory
      // this run cannot read or delete from — no permission to it, a disk that
      // gave out — costs this one skill its prune, and the run reports what it
      // could not do rather than throwing the fetch away over it. Only a
      // filesystem error is absorbed: anything else is a defect in the walk, and
      // one that turned into a warning would take a skipped prune with it
      // quietly. `isFileSystemError` recognizes an I/O failure by its `errno`
      // code, so a `code` of another shape — the `UNKNOWN` libuv falls back to
      // for a system error it cannot translate — is rethrown rather than warned
      // about. That is the side to err on here: a prune silently skipped is
      // worse than a fetch that says why it stopped. The message is stripped
      // too, since a filesystem error carries the local path it failed on.
      if (!isFileSystemError(error)) {
        throw error;
      }
      // "Stopped partway", not "did not prune": entries deleted before the
      // failure are already recorded, and the summary lists them.
      logger.warn(
        `Stopped partway through pruning ${quoteForLog(skillDir)}. ` +
          `${stripControlCharacters(formatError(error))}`,
      );
    }
  }

  if (deleted.length > 0) {
    // Every deletion is already listed in the summary, but the summary is a
    // wall of mostly-good news and this is the part that cannot be undone. It
    // also names the flag that turns it off, since the caller who is surprised
    // by it is exactly the caller who did not know there was one.
    logger.warn(
      `Deleted ${deleted.length} local ${deleted.length === 1 ? "path" : "paths"} inside the ` +
        `skill ${skillDirs.size === 1 ? "directory" : "directories"} this fetch wrote, because ` +
        `the remote skill no longer has ${deleted.length === 1 ? "it" : "them"}. They are listed ` +
        `in the summary below. Pass --no-prune to keep local files instead.`,
    );
  }

  return deleted;
}

/**
 * Whether the path could not be resolved because the links on the way to it
 * lead in a circle, or too far.
 */
function isSymbolicLinkLoopError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ELOOP";
}

/**
 * Whether removing the directory failed because something is still in it.
 */
function isDirectoryNotEmptyError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error.code === "ENOTEMPTY" || error.code === "EEXIST")
  );
}

/**
 * Whether the path is a symbolic link, without following it. A path that is not
 * there at all is not a link.
 */
async function isSymbolicLink(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isSymbolicLink();
  } catch (error) {
    if (isFileNotFoundError(error)) {
      return false;
    }
    throw error;
  }
}

/**
 * Whether a fetched file is a skill's supporting file, the one kind of file
 * whose executable bit matters: an agent is told to run `scripts/run.sh`,
 * never a rule. Only such a file is worth a tree lookup or a chmod.
 */
function isSkillSupportingPath(relativePath: string): boolean {
  return (
    classifySkillPath(relativePath).kind === "skill" &&
    posix.basename(relativePath) !== SKILL_FILE_NAME
  );
}

/**
 * A summary for a run that matched nothing, so had nothing to write or prune.
 */
function emptyFetchSummary(params: { source: string; ref: string }): FetchSummary {
  const { source, ref } = params;
  return { source, ref, files: [], created: 0, overwritten: 0, skipped: 0, deleted: 0 };
}

/**
 * Parameters for fetch operation
 */
export type FetchParams = {
  source: string;
  options?: FetchOptions;
  outputRoot?: string;
  logger: Logger;
};

/**
 * Fetch files from a Git repository
 * Searches for feature directories (rules/, commands/, skills/, etc.) directly at the specified path
 *
 * When target is "rulesync" (default), files are fetched as-is.
 * When target is a tool target (e.g., "claudecode"), files are fetched to a temp directory,
 * converted to rulesync format, and written to the output directory.
 */
export async function fetchFiles(params: FetchParams): Promise<FetchSummary> {
  const { source, options = {}, outputRoot = process.cwd(), logger } = params;

  // Parse source
  const parsed = parseSource(source);

  // Check if provider is supported
  if (parsed.provider === "gitlab") {
    throw new Error(
      "GitLab is not yet supported. Currently only GitHub repositories are supported.",
    );
  }

  // Resolve options
  const resolvedRef = options.ref ?? parsed.ref;
  // Normalize backslashes to forward slashes for GitHub API compatibility.
  const resolvedPath = toPosixPath(options.path ?? parsed.path ?? ".");
  const outputDir = options.output ?? RULESYNC_RELATIVE_DIR_PATH;
  const conflictStrategy: ConflictStrategy = options.conflict ?? "overwrite";
  const prune = options.prune ?? true;
  const enabledFeatures = resolveFeatures(options.features);
  // The CLI flag reaches here unparsed, so a deprecated alias (`grokcli`) is
  // rewritten here too.
  const target: FetchTarget = resolveToolTargetAlias({ name: options.target ?? "rulesync" });
  const requestedSkills = options.skills ?? [];
  const interactive = options.interactive ?? false;

  validateSkillSelectionOptions({ requestedSkills, interactive, enabledFeatures });

  // Validate output directory to prevent path traversal attacks
  checkPathTraversal({
    relativePath: outputDir,
    intendedRootDir: outputRoot,
  });

  const outputBasePath = join(outputRoot, outputDir);

  // Initialize GitHub client
  const token = GitHubClient.resolveToken(options.token);
  const client = new GitHubClient({ token });

  // Validate repository
  logger.debug(`Validating repository: ${parsed.owner}/${parsed.repo}`);
  const isValid = await client.validateRepository(parsed.owner, parsed.repo);
  if (!isValid) {
    throw new GitHubClientError(
      `Repository not found: ${parsed.owner}/${parsed.repo}. Check the repository name and your access permissions.`,
      404,
    );
  }

  // Resolve ref to use
  const ref = resolvedRef ?? (await client.getDefaultBranch(parsed.owner, parsed.repo));
  // A default branch name is chosen by the remote repository, and git allows
  // characters in it that reorder a terminal line, so it is quoted for the log
  // like every other remote-controlled string this command prints.
  logger.debug(`Using ref: ${quoteForLog(ref)}`);

  // If target is a tool format, use conversion flow
  if (isToolTarget(target)) {
    return fetchAndConvertToolFiles({
      client,
      parsed,
      ref,
      resolvedPath,
      enabledFeatures,
      requestedSkills,
      interactive,
      target,
      outputDir,
      outputRoot,
      conflictStrategy,
      logger,
    });
  }

  // Create semaphore for concurrency control
  const semaphore = new Semaphore(FETCH_CONCURRENCY_LIMIT);

  // Collect all files to fetch from feature directories directly
  const { files: collectedFiles, incompleteRemoteDirs } = await collectFeatureFiles({
    client,
    owner: parsed.owner,
    repo: parsed.repo,
    basePath: resolvedPath,
    ref,
    enabledFeatures,
    semaphore,
    logger,
  });

  const selectedFiles = await applySkillSelection({
    files: collectedFiles,
    requestedSkills,
    interactive,
    outputBasePath,
    logger,
  });
  const filesToFetch = await resolveSingleFileFeatureDestinations({
    files: selectedFiles,
    outputBasePath,
    logger,
  });

  if (filesToFetch.length === 0) {
    logger.warn(`No files found matching enabled features: ${enabledFeatures.join(", ")}`);
    return emptyFetchSummary({ source: `${parsed.owner}/${parsed.repo}`, ref });
  }

  // One tree listing per run, and only when a file that can carry a mode is
  // being fetched: a rules-only fetch has nothing to chmod and gets no request
  // and no truncation warning about scripts it never wrote.
  const executablePaths = filesToFetch.some((file) => isSkillSupportingPath(file.relativePath))
    ? await resolveExecutablePaths({
        client,
        owner: parsed.owner,
        repo: parsed.repo,
        ref,
        logger,
      })
    : new Set<string>();

  // Validate paths and check file sizes first (synchronous checks)
  for (const { relativePath, size } of filesToFetch) {
    checkPathTraversal({
      relativePath,
      intendedRootDir: outputBasePath,
    });

    validateFileSize(relativePath, size);
  }

  // checkPathTraversal above is textual only. Refuse, before anything is
  // written, a target that a symbolic link already in the project (a
  // symlinked `.rulesync/skills/<name>`, say) leads outside the output root.
  // A link that stays inside the project is fine (a skill linked to a shared
  // one), except into version-control metadata: a committed
  // `.rulesync/skills/x/SKILL.md -> ../../../.git/config` would hand the remote
  // bytes to git.
  for (const { relativePath } of filesToFetch) {
    const targetPath = join(outputBasePath, relativePath);
    await assertPathResolvesInsideRoot({ rootPath: outputRoot, targetPath });
    await assertLandingOutsideVcsMetadata({ rootPath: outputRoot, targetPath });
  }

  // Process files in parallel with concurrency control
  // Note: Promise.all fails fast - if any promise rejects, others continue running but
  // may have already written files. This behavior is consistent with sequential execution,
  // but the window for partial writes is larger with parallel execution.
  const writeResults = await Promise.all(
    filesToFetch.map(async ({ remotePath, relativePath, size }) => {
      const localPath = join(outputBasePath, relativePath);
      const exists = await fileExists(localPath);

      if (exists && conflictStrategy === "skip") {
        logger.debug(`Skipping existing file: ${quoteForLog(relativePath)}`);
        return { relativePath, status: "skipped" as const };
      }

      const listed = {
        client,
        owner: parsed.owner,
        repo: parsed.repo,
        file: { path: remotePath, size },
        ref,
      };
      // A skill can carry any kind of file beside its SKILL.md, so those are
      // copied as bytes; everything else that is fetched is text.
      if (isSkillSupportingPath(relativePath)) {
        let content: Buffer;
        try {
          content = await withSemaphore(semaphore, () => getListedFileBuffer(listed));
        } catch (error) {
          if (!(error instanceof GitHubFileTooLargeError)) {
            throw error;
          }
          logger.warn(
            `Skipping file ${quoteForLog(relativePath)}, a symlink to a file over the limit (${formatMegabytes(error.size)}MB exceeds ${MAX_FILE_SIZE_MB}MB limit).`,
          );
          return undefined;
        }
        await writeFileBuffer(localPath, content);
      } else {
        const content = await withSemaphore(semaphore, () => getListedFileContent(listed));
        // The size of the file itself, where the listed one is that of a symlink.
        validateFileSize(relativePath, Buffer.byteLength(content));
        await writeFileContent(localPath, content);
      }
      if (isSkillSupportingPath(relativePath) && executablePaths.has(remotePath)) {
        await applyFileMode(localPath, 0o755);
      }

      const status = exists ? ("overwritten" as const) : ("created" as const);
      logger.debug(`Wrote: ${quoteForLog(relativePath)} (${status})`);
      return { relativePath, status };
    }),
  );

  const pruneResults = await maybePruneStaleSkillFiles({
    prune,
    conflictStrategy,
    outputRoot,
    outputBasePath,
    fetchedFiles: filesToFetch,
    incompleteRemoteDirs,
    logger,
  });

  const results = [...writeResults.filter((result) => result !== undefined), ...pruneResults];

  // Calculate summary
  const summary: FetchSummary = {
    source: `${parsed.owner}/${parsed.repo}`,
    ref,
    files: results,
    created: results.filter((r) => r.status === "created").length,
    overwritten: results.filter((r) => r.status === "overwritten").length,
    skipped: results.filter((r) => r.status === "skipped").length,
    deleted: results.filter((r) => r.status === "deleted").length,
  };

  return summary;
}

/**
 * Collect files from feature directories
 */
async function collectFeatureFiles(params: {
  client: GitHubClient;
  owner: string;
  repo: string;
  basePath: string;
  ref: string;
  enabledFeatures: Feature[];
  semaphore: Semaphore;
  logger: Logger;
}): Promise<CollectedFeatureFiles> {
  const { client, owner, repo, basePath, ref, enabledFeatures, semaphore, logger } = params;

  // Remote directories GitHub did not enumerate in full. Fetching is unaffected
  // — whatever was listed is still fetched — but pruning is not, so the paths
  // travel with the files.
  const incompleteRemoteDirs = new Set<string>();

  // Cache directory listing results to avoid duplicate API calls
  // File-based features (ignore, mcp, hooks) all list the same basePath directory
  const dirCache = new Map<string, Promise<GitHubFileEntry[]>>();

  async function getCachedDirectory(path: string): Promise<GitHubFileEntry[]> {
    let promise = dirCache.get(path);
    if (promise === undefined) {
      promise = withSemaphore(semaphore, () => client.listDirectory(owner, repo, path, ref));
      dirCache.set(path, promise);
    }
    return promise;
  }

  const tasks = enabledFeatures.flatMap((feature) =>
    FEATURE_SOURCE_TREE_ENTRIES[feature].map((featurePath) => ({ feature, featurePath })),
  );

  const results = await Promise.all(
    tasks.map(async ({ featurePath }) => {
      const fullPath =
        basePath === "." || basePath === "" ? featurePath : posix.join(basePath, featurePath);
      const collected: Array<{ remotePath: string; relativePath: string; size: number }> = [];

      try {
        // Check if it's a file (mcp.json, .aiignore, hooks.json)
        if (featurePath.includes(".")) {
          // Try to get the file directly
          try {
            const entries = await getCachedDirectory(
              basePath === "." || basePath === "" ? "." : basePath,
            );
            const fileEntry = entries.find((e) => e.name === featurePath && e.type === "file");
            if (fileEntry) {
              collected.push({
                remotePath: fileEntry.path,
                relativePath: featurePath,
                size: fileEntry.size,
              });
            }
          } catch (error) {
            // Only skip 404 errors (file not found), re-throw other errors
            if (isGitHubNotFoundError(error)) {
              logger.debug(`File not found: ${quoteForLog(fullPath)}`);
            } else {
              throw error;
            }
          }
        } else {
          // It's a directory (rules/, commands/, skills/, subagents/)
          const dirFiles = await listDirectoryRecursive({
            client,
            owner,
            repo,
            path: fullPath,
            ref,
            semaphore,
            onIncompleteDirectory: (remoteDirPath) => {
              incompleteRemoteDirs.add(remoteDirPath);
            },
          });

          for (const file of dirFiles) {
            // Calculate relative path from base. `posix.relative` rather than a
            // length-based cut, because the base path is whatever `--path` was
            // given — `./pkg` and `pkg/` both name the directory that
            // `posix.join` above normalized to `pkg`.
            const relativePath =
              basePath === "." || basePath === ""
                ? file.path
                : posix.relative(posix.normalize(basePath), file.path);

            collected.push({
              remotePath: file.path,
              relativePath,
              size: file.size,
            });
          }
        }
      } catch (error) {
        // Check for 404 errors (feature not found)
        if (isGitHubNotFoundError(error)) {
          // Feature directory/file not found, skip silently
          logger.debug(`Feature not found: ${quoteForLog(fullPath)}`);
          return collected;
        }
        throw error;
      }

      return collected;
    }),
  );

  const files = dropAmbiguousRemotePaths({
    files: results.flat(),
    incompleteRemoteDirs,
    logger,
  });
  for (const file of files) {
    validateRemoteRelativePath(file.relativePath);
  }

  return { files, incompleteRemoteDirs };
}

/**
 * Fetch tool-specific files and convert them to rulesync format
 */
async function fetchAndConvertToolFiles(params: {
  client: GitHubClient;
  parsed: ParsedSource;
  ref: string;
  resolvedPath: string;
  enabledFeatures: Feature[];
  requestedSkills: string[];
  interactive: boolean;
  target: ToolTarget;
  outputDir: string;
  outputRoot: string;
  conflictStrategy: ConflictStrategy;
  logger: Logger;
}): Promise<FetchSummary> {
  const {
    client,
    parsed,
    ref,
    resolvedPath,
    enabledFeatures,
    requestedSkills,
    interactive,
    target,
    outputDir,
    outputRoot,
    conflictStrategy,
    logger,
  } = params;

  const outputBasePath = join(outputRoot, outputDir);

  // Create a unique temporary directory
  const tempDir = await createTempDirectory();
  logger.debug(`Created temp directory: ${tempDir}`);

  // Create semaphore for concurrency control
  const semaphore = new Semaphore(FETCH_CONCURRENCY_LIMIT);

  try {
    // Collect files using rulesync feature paths (rules/, commands/, etc.)
    // External repos use these paths directly without tool-specific prefixes
    const { files: collectedFiles } = await collectFeatureFiles({
      client,
      owner: parsed.owner,
      repo: parsed.repo,
      basePath: resolvedPath,
      ref,
      enabledFeatures,
      semaphore,
      logger,
    });

    const filesToFetch = await applySkillSelection({
      files: collectedFiles,
      requestedSkills,
      interactive,
      outputBasePath,
      logger,
    });

    if (filesToFetch.length === 0) {
      logger.warn(`No files found matching enabled features: ${enabledFeatures.join(", ")}`);
      return emptyFetchSummary({ source: `${parsed.owner}/${parsed.repo}`, ref });
    }

    // Validate file sizes first
    for (const { relativePath, size } of filesToFetch) {
      validateFileSize(relativePath, size);
    }

    // Fetch files to temp directory with tool-specific structure in parallel
    // Map rulesync paths to tool-specific paths
    const toolPaths = getToolPathMapping(target);

    await Promise.all(
      filesToFetch.map(async ({ remotePath, relativePath, size }) => {
        // Map the relative path to tool-specific structure
        const toolRelativePath = mapToToolPath(relativePath, toolPaths);
        checkPathTraversal({
          relativePath: toolRelativePath,
          intendedRootDir: tempDir,
        });
        const localPath = join(tempDir, toolRelativePath);

        // Fetch file content with concurrency control, then write locally
        const content = await withSemaphore(semaphore, () =>
          getListedFileContent({
            client,
            owner: parsed.owner,
            repo: parsed.repo,
            file: { path: remotePath, size },
            ref,
          }),
        );
        await writeFileContent(localPath, content);
        logger.debug(`Fetched to temp: ${quoteForLog(toolRelativePath)}`);
      }),
    );

    // Convert fetched files to rulesync format
    const { results } = await convertFetchedFilesToRulesync({
      tempDir,
      outputDir: outputBasePath,
      outputRoot,
      target,
      features: enabledFeatures,
      conflictStrategy,
      logger,
    });

    logger.debug(`Converted ${results.length} files from ${target} format to rulesync format`);

    return {
      source: `${parsed.owner}/${parsed.repo}`,
      ref,
      files: results,
      created: results.filter((r) => r.status === "created").length,
      overwritten: results.filter((r) => r.status === "overwritten").length,
      skipped: results.filter((r) => r.status === "skipped").length,
      // Skills are the only directory-based feature, and `convertFetchedFilesToRulesync`
      // does not convert them at all, so this path never writes a skill directory
      // there would be anything to prune.
      deleted: 0,
    };
  } finally {
    // Clean up temp directory
    await removeTempDirectory(tempDir);
  }
}

type DirFeature = "commands" | "subagents" | "skills" | "checks" | "workflows";

/**
 * Directory-based features whose rulesync paths (`<feature>/...`) map onto a
 * tool directory, in the order `mapToToolPath` tries them. Each resolver
 * returns the tool's relative directory, or `undefined` when the target does
 * not support the feature.
 */
const DIR_FEATURE_PATH_RESOLVERS: ReadonlyArray<{
  feature: DirFeature;
  resolve: (target: ToolTarget) => string | undefined;
}> = [
  {
    feature: "commands",
    resolve: (target) =>
      CommandsProcessor.getToolTargets({ global: false, includeSimulated: false }).includes(target)
        ? CommandsProcessor.getFactory(target)?.class.getSettablePaths({ global: false })
            .relativeDirPath
        : undefined,
  },
  {
    feature: "subagents",
    resolve: (target) =>
      SubagentsProcessor.getToolTargets({
        global: false,
        includeSimulated: false,
        importOnly: true,
      }).includes(target)
        ? SubagentsProcessor.getFactory(target)?.class.getSettablePaths({ global: false })
            .relativeDirPath
        : undefined,
  },
  {
    feature: "skills",
    resolve: (target) =>
      SkillsProcessor.getToolTargets({ global: false }).includes(target)
        ? SkillsProcessor.getFactory(target)?.class.getSettablePaths({ global: false })
            .relativeDirPath
        : undefined,
  },
  {
    feature: "checks",
    resolve: (target) =>
      ChecksProcessor.getToolTargets({ global: false }).includes(target)
        ? ChecksProcessor.getFactory(target)?.class.getSettablePaths({ global: false })
            .relativeDirPath
        : undefined,
  },
  {
    feature: "workflows",
    resolve: (target) =>
      WorkflowsProcessor.getToolTargets({ global: false }).includes(target)
        ? WorkflowsProcessor.getFactory(target)?.class.getSettablePaths({ global: false })
            .relativeDirPath
        : undefined,
  },
];

type ToolPathMapping = {
  rules?: { root?: string; nonRoot?: string };
  dirs: Partial<Record<DirFeature, string>>;
  /** File extension of the target's workflow scripts (`.dwf.ts` for ZCode). */
  workflowFileExtension?: string;
};

/**
 * Get tool-specific path mapping for a target
 * Returns a mapping from rulesync feature paths to tool-specific paths
 */
function getToolPathMapping(target: ToolTarget): ToolPathMapping {
  // Get tool-specific paths from each processor class
  const mapping: ToolPathMapping = { dirs: {} };

  // Rules paths
  const supportedRulesTargets = RulesProcessor.getToolTargets({ global: false });
  if (supportedRulesTargets.includes(target)) {
    const factory = RulesProcessor.getFactory(target);
    if (factory) {
      const paths = factory.class.getSettablePaths({ global: false });
      mapping.rules = {
        root: paths.root?.relativeFilePath,
        nonRoot: paths.nonRoot?.relativeDirPath,
      };
    }
  }

  for (const { feature, resolve } of DIR_FEATURE_PATH_RESOLVERS) {
    const relativeDirPath = resolve(target);
    if (relativeDirPath !== undefined) {
      mapping.dirs[feature] = relativeDirPath;
    }
  }

  if (mapping.dirs.workflows !== undefined) {
    mapping.workflowFileExtension = WorkflowsProcessor.getFactory(target)?.class.getFileExtension();
  }

  return mapping;
}

/**
 * Map a rulesync-style relative path to tool-specific path
 */
function mapToToolPath(relativePath: string, toolPaths: ToolPathMapping): string {
  // Check if this is a rules file
  if (relativePath.startsWith("rules/")) {
    const restPath = relativePath.substring("rules/".length);
    if (toolPaths.rules?.nonRoot) {
      return join(toolPaths.rules.nonRoot, restPath);
    }
  }

  // Check if this is a root rule file (e.g., CLAUDE.md, AGENTS.md)
  if (toolPaths.rules?.root && relativePath === toolPaths.rules.root) {
    return relativePath;
  }

  // Check the directory-based features (commands, subagents, skills, checks)
  for (const { feature } of DIR_FEATURE_PATH_RESOLVERS) {
    const prefix = `${feature}/`;
    const toolDirPath = toolPaths.dirs[feature];
    if (relativePath.startsWith(prefix) && toolDirPath) {
      const restPath = relativePath.substring(prefix.length);
      // A workflow keeps its name but takes the target's extension, so the
      // processor that loads the temp tree finds it (`a.js` -> `a.dwf.ts`).
      if (feature === "workflows" && toolPaths.workflowFileExtension) {
        return join(
          toolDirPath,
          replaceWorkflowFileExtension({
            fileName: restPath,
            from: WORKFLOW_FILE_EXTENSION,
            to: toolPaths.workflowFileExtension,
          }),
        );
      }
      return join(toolDirPath, restPath);
    }
  }

  // Default: return as-is
  return relativePath;
}

function fetchStatusIcon(status: FetchFileResult["status"]): string {
  switch (status) {
    case "skipped":
      return "-";
    // Deliberately not the same mark as a write: a deletion is the one part of a
    // fetch that destroys local work, so it must not read as another file added.
    case "deleted":
      return "\u2717";
    default:
      return "\u2713";
  }
}

function fetchStatusText(status: FetchFileResult["status"]): string {
  switch (status) {
    case "created":
      return "(created)";
    case "overwritten":
      return "(overwritten)";
    case "skipped":
      return "(skipped - already exists)";
    case "deleted":
      return "(deleted - no longer in the remote skill)";
  }
}

/**
 * Format fetch summary for display
 */
export function formatFetchSummary(summary: FetchSummary): string {
  const lines: string[] = [];

  // The ref comes from the remote repository when it was not given on the
  // command line, so it is stripped alongside the paths below.
  lines.push(`Fetched from ${summary.source}@${stripControlCharacters(summary.ref)}:`);

  for (const file of summary.files) {
    const icon = fetchStatusIcon(file.status);
    const statusText = fetchStatusText(file.status);
    // A deleted path is a local name read back off the disk, so unlike a
    // fetched one it never went through the checks on a remote path. An escape
    // sequence in it could rewrite or erase the lines around it, and the lines
    // around it are the record of what this command deleted.
    // Not quoted, unlike the same paths in the log lines: this is a listing of
    // one path per line rather than a sentence a name could prefix, and quoting
    // every row would put a pair of marks on names that are almost always
    // ordinary. The cost is that a name ending in something shaped like the
    // status column can be misread as one — within its own row only, since the
    // strip above leaves it nothing to end the line with.
    lines.push(`  ${icon} ${stripControlCharacters(file.relativePath)} ${statusText}`);
  }

  const parts: string[] = [];
  if (summary.created > 0) parts.push(`${summary.created} created`);
  if (summary.overwritten > 0) parts.push(`${summary.overwritten} overwritten`);
  if (summary.skipped > 0) parts.push(`${summary.skipped} skipped`);
  if (summary.deleted > 0) parts.push(`${summary.deleted} deleted`);

  lines.push("");
  const summaryText = parts.length > 0 ? parts.join(", ") : "no files";
  lines.push(`Summary: ${summaryText}`);

  return lines.join("\n");
}
