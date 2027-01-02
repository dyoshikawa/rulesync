import { lstatSync, statSync } from "node:fs";
import { basename, dirname, join, normalize, posix, relative, resolve, sep } from "node:path";

import { AGENTSMD_RULE_FILE_NAME } from "../../constants/agentsmd-paths.js";
import { CLINE_NON_RULE_SUBDIRS, CLINERULES_DIR } from "../../constants/cline-paths.js";
import { SKILL_FILE_NAME } from "../../constants/general.js";
import {
  CURATED_RULES_FEATURE_SUBDIR,
  RULES_FEATURE_SUBDIR,
  RULESYNC_RULES_RELATIVE_DIR_PATH,
} from "../../constants/rulesync-paths.js";
import { isWildcardSelection, normalizeRuleFilterName } from "../../lib/sources-artifacts.js";
import {
  FeatureProcessor,
  formatCuratedCaseCollisionWarning,
  groupSpellingsByCaseFoldedIdentity,
  mergeByCaseInsensitiveIdentity,
} from "../../types/feature-processor.js";
import type { FeatureOptions } from "../../types/features.js";
import { Language, appendLanguageBlock, stripLanguageBlock } from "../../types/language.js";
import { RulesyncFile } from "../../types/rulesync-file.js";
import { ToolFile } from "../../types/tool-file.js";
import { ToolTarget } from "../../types/tool-targets.js";
import { caseFoldIdentity } from "../../utils/case-fold-identity.js";
import { quoteForLog, stripControlCharacters } from "../../utils/control-characters.js";
import {
  CURATED_RULE_FRONTMATTER_KEYS,
  keepCuratedFrontmatterKeys,
  listDroppedRuleScopeKeys,
} from "../../utils/curated-frontmatter.js";
import { formatError } from "../../utils/error.js";
import {
  addTrailingNewline,
  checkPathTraversal,
  directoryExistsStrict,
  displayPath,
  fileExists,
  filterOutPathsInGitIgnoredDirectories,
  findFilesByGlobs,
  readFileContent,
  readFileContentOrNull,
  relativePathHoldsBackslashName,
  resolvedRelativePath,
  toPosixPath,
  isSameInode,
} from "../../utils/file.js";
import { type Logger, warnOnceWithFallback } from "../../utils/logger.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";
import { reportToolLoadError } from "../../utils/tool-load-failure.js";
import { encodeToonRecords } from "../../utils/toon.js";
import * as v from "../../utils/valibot.js";
import { CommandsProcessor } from "../commands/commands-processor.js";
import {
  describeMalformedCodexReviewSection,
  removeCodexReviewSection,
} from "../shared/codex-review-section.js";
import { RulesyncSkill } from "../skills/rulesync-skill.js";
import { SkillsProcessor } from "../skills/skills-processor.js";
import { SubagentsProcessor } from "../subagents/subagents-processor.js";
import { AmpRule } from "./amp-rule.js";
import { ClaudecodeLanguageSettings } from "./claudecode-language-settings.js";
import { ClaudecodeRule } from "./claudecode-rule.js";
import {
  normalizeRelativeDir,
  toInstructionBudgetFile,
  findProjectInstructionBudgetFindings,
} from "./instruction-budget.js";
import { extractRuleManagedBlock } from "./rule-managed-block.js";
import { RulesyncRule, formatRulePaths } from "./rulesync-rule.js";
import {
  RulesProcessorToolTarget,
  RulesProcessorToolTargetSchema,
  RuleDiscoveryMode,
  RuleCollisionPolicy,
  ToolRuleFactory,
  toolRuleFactories,
} from "./tool-rule-factories.js";
import { ToolRule, ToolRuleExtraFixedFile } from "./tool-rule.js";

/** A tool rule's output path relative to its output root, for comparison. */
const toolOutputPath = (toolRule: ToolRule): string =>
  posix.join(normalizeRelativeDir(toolRule.getRelativeDirPath()), toolRule.getRelativeFilePath());

const findClineNonRuleSubdir = (segment: string | undefined) =>
  CLINE_NON_RULE_SUBDIRS.find((directory) => directory === segment?.toLowerCase());

/**
 * Whether `dirPath` is a directory of `.clinerules/` that Cline leaves out of its
 * rules, also when a case-insensitive file system lists it as `Workflows/`, or
 * when it is a link beside the directory that leads to it: the commands import
 * already reads those files.
 */
const isClineNonRuleDir = ({
  dirPath,
  rulesDirPath,
}: {
  dirPath: string;
  rulesDirPath: string;
}): boolean => {
  const name = relative(rulesDirPath, dirPath);
  const directory = findClineNonRuleSubdir(name);
  const options = { bigint: true, throwIfNoEntry: false } as const;
  if (
    directory === undefined &&
    dirname(name) === "." &&
    lstatSync(dirPath, options)?.isSymbolicLink()
  ) {
    const target = statSync(dirPath, options);
    return CLINE_NON_RULE_SUBDIRS.some((subdir) => {
      const reserved = statSync(join(rulesDirPath, subdir), options);
      return target !== undefined && reserved !== undefined && isSameInode(target, reserved);
    });
  }
  if (directory === undefined || directory === name) {
    return directory !== undefined;
  }
  const listed = lstatSync(dirPath, options);
  const reserved = lstatSync(join(rulesDirPath, directory), options);
  return (
    listed !== undefined &&
    reserved !== undefined &&
    listed.dev === reserved.dev &&
    listed.ino === reserved.ino
  );
};

/**
 * The leading `---` frontmatter block (with its closing delimiter line) that
 * every one of `contents` starts with, or `undefined` when one lacks it or the
 * blocks differ.
 */
const findSharedLeadingFrontmatter = (contents: string[]): string | undefined => {
  const blocks = contents.map(
    (content) => /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.exec(content)?.[0],
  );
  const first = blocks[0];
  return first !== undefined && blocks.every((block) => block === first) ? first : undefined;
};

/**
 * Whether a group of rules colliding on one output path is composed into one
 * file, and the frontmatter block the composed file keeps, if any.
 */
const decideRuleComposition = ({
  group,
  collisionPolicy,
}: {
  group: RuleConversion[];
  collisionPolicy: RuleCollisionPolicy;
}): { shouldCompose: boolean; sharedRootFrontmatter: string | undefined } => {
  const contents = group.map(({ toolRule }) => toolRule.getFileContent());
  const allGeneratedRulesAreRoots = group.every(({ toolRule }) => toolRule.isRoot());
  // Composition is only structure-preserving when every fragment is plain
  // Markdown. An adapter may prepend a frontmatter block to some outputs
  // (Amp gates non-root files on a leading `globs:` block); concatenating
  // such a fragment would bury its block mid-body where the tool no longer
  // reads it, so those groups fall through to preserve-or-reject instead.
  const allFragmentsArePlain = group.every(({ toolRule }) => toolRule.composesAsPlainMarkdown());
  // A root file that an adapter always writes with the same fixed
  // frontmatter (Antigravity's plugin `rules/AGENTS.md`) composes too: the
  // block is kept once at the top and only the bodies are concatenated.
  const sharedRootFrontmatter = allGeneratedRulesAreRoots
    ? findSharedLeadingFrontmatter(contents)
    : undefined;
  const shouldCompose =
    ((collisionPolicy === "fold" || collisionPolicy === "compose" || allGeneratedRulesAreRoots) &&
      allFragmentsArePlain) ||
    sharedRootFrontmatter !== undefined;
  return { shouldCompose, sharedRootFrontmatter };
};

/**
 * Concatenate colliding rule fragments. With `sharedFrontmatter` (the block
 * every fragment starts with), the block is stripped from each fragment and
 * written once at the top.
 */
const composeRuleFragments = ({
  contents,
  sharedFrontmatter,
}: {
  contents: string[];
  sharedFrontmatter: string | undefined;
}): string => {
  const merged = contents
    .map((content) => content.slice(sharedFrontmatter?.length ?? 0).trim())
    .filter((content) => content.length > 0)
    .join("\n\n");
  return sharedFrontmatter === undefined ? merged : `${sharedFrontmatter}${merged}\n`;
};

const RulesFeatureOptionsSchema = v.looseObject({
  ruleDiscoveryMode: v.optional(v.picklist(["none", "explicit"])),
  includeLocalRoot: v.optional(v.boolean()),
  includeRoot: v.optional(v.boolean()),
});

const resolveRuleDiscoveryMode = ({
  defaultMode,
  options,
}: {
  defaultMode: RuleDiscoveryMode;
  options?: FeatureOptions;
}): RuleDiscoveryMode => {
  if (defaultMode === "claudecode-legacy") {
    return defaultMode;
  }
  if (!options) return defaultMode;
  const parsed = v.safeParse(RulesFeatureOptionsSchema, options);
  if (!parsed.success) {
    throw new Error(
      `Invalid options for rules feature: ${parsed.error.message}. ` +
        '`ruleDiscoveryMode` must be either "none" or "explicit".',
    );
  }
  if (!parsed.data.ruleDiscoveryMode) {
    return defaultMode;
  }
  return parsed.data.ruleDiscoveryMode === "none" ? "auto" : "toon";
};

type BooleanRulesOptionKey = "includeLocalRoot" | "includeRoot";

/** Resolve a boolean rules feature option that defaults to `true`. */
const resolveBooleanRulesOption = ({
  options,
  key,
}: {
  options?: FeatureOptions;
  key: BooleanRulesOptionKey;
}): boolean => {
  if (!options) return true;
  const parsed = v.safeParse(v.looseObject({ [key]: v.optional(v.boolean()) }), options);
  if (!parsed.success) {
    throw new Error(
      `Invalid options for rules feature: ${parsed.error.message}. ` +
        `\`${key}\` must be a boolean.`,
    );
  }
  return parsed.data[key] ?? true;
};

/**
 * Resolve the `include` rules option: the names of the rules this target
 * receives, or `undefined` when the option is unset (every rule is eligible).
 */
const resolveRuleIncludeOption = (options?: FeatureOptions): string[] | undefined => {
  if (!options) return undefined;
  const parsed = v.safeParse(v.looseObject({ include: v.optional(v.array(v.string())) }), options);
  if (!parsed.success) {
    throw new Error(
      `Invalid options for rules feature: ${parsed.error.message}. ` +
        "`include` must be an array of rule names.",
    );
  }
  return parsed.data.include;
};

/**
 * The normalized, de-duplicated rule names the `include` rules option
 * selects, or `undefined` when it selects every rule (unset or `["*"]`).
 */
const resolveIncludedRuleNames = (options?: FeatureOptions): string[] | undefined => {
  const include = resolveRuleIncludeOption(options);
  if (include === undefined) return undefined;
  const names = [...new Set(include.map(normalizeRuleFilterName))];
  return isWildcardSelection(names) ? undefined : names;
};

/**
 * The name the `include` rules option selects a rule by: its path under
 * `rules/` (or `rules/.curated/`) without the `.md` extension, normalized the
 * same way as `sources[].rules`. A rule at the top of the directory is matched
 * by its file name alone, e.g. `git-safety` for `git-safety.md`.
 */
const getRuleSelectionName = (rule: RulesyncRule): string =>
  normalizeRuleFilterName(toPosixPath(rule.getRelativeFilePath()));

/**
 * The `claudecode` target writes rules into the same output root as the
 * processor's target, in this run or in a run over the configuration file's
 * targets. `featureOptions` are claudecode's rules options, whose `include`
 * decides which rules it writes.
 */
export type ClaudecodeRulesCoTarget = {
  featureOptions?: FeatureOptions;
  /**
   * claudecode is not part of this run, only of the configuration file: a rule
   * counts as written by it only when its file is there with the content
   * claudecode would write now.
   */
  onlyFilesOnDisk?: boolean;
};

type RuleConversion = {
  toolRule: ToolRule;
  rulesyncRule: RulesyncRule;
};

/** How many of the rules each output path holds, before any are composed. */
const countOutputPaths = (convertedRules: readonly RuleConversion[]): Map<string, number> => {
  const counts = new Map<string, number>();
  for (const { toolRule } of convertedRules) {
    const path = toolRule.getFilePath();
    counts.set(path, (counts.get(path) ?? 0) + 1);
  }
  return counts;
};

const allToolTargetKeys = [...toolRuleFactories.keys()];

const rulesProcessorToolTargets: ToolTarget[] = allToolTargetKeys.filter((target) => {
  const factory = toolRuleFactories.get(target);
  return factory?.meta.supportsProject !== false;
});

const rulesProcessorToolTargetsGlobal: ToolTarget[] = allToolTargetKeys.filter((target) => {
  const factory = toolRuleFactories.get(target);
  return factory?.meta.supportsGlobal ?? false;
});

/**
 * Factory retrieval function type for dependency injection.
 * Allows injecting custom factory implementations for testing purposes.
 */
type GetFactory = (target: RulesProcessorToolTarget) => ToolRuleFactory;

const defaultGetFactory: GetFactory = (target) => {
  const factory = toolRuleFactories.get(target);
  if (!factory) {
    throw new Error(`Unsupported tool target: ${target}`);
  }
  return factory;
};

/**
 * How many skipped import-only paths a single warning names before it
 * summarizes the rest. Keeps one line readable when a rules directory holds
 * dozens of files.
 */
const MAX_LISTED_SKIPPED_IMPORT_ONLY_PATHS = 10;

/** What every `loadToolFiles` scan shares. */
type ToolFileLoadContext = {
  factory: ToolRuleFactory;
  settablePaths: ReturnType<ToolRuleFactory["class"]["getSettablePaths"]>;
  forDeletion: boolean;
  /** Whether `includeRoot: false` leaves the root files out. */
  omitsRootFiles: boolean;
  /** The tool's own root file paths; see `loadToolFiles`. */
  primaryRootFilePaths: string[];
};

/**
 * Fall back to a tool's legacy roots when its primary root file is absent.
 *
 * The primary hits are passed in rather than globbed here, so that callers
 * which need "the root file Rulesync generates" — rather than "whatever root
 * the tool will read" — can keep the two apart. A legacy root is a file
 * Rulesync reads but never writes, and the difference matters to them.
 */
const findFilesWithFallback = async (
  primaryFilePaths: string[],
  alternativeRoots: Array<{ relativeDirPath: string; relativeFilePath: string }> | undefined,
  buildAltGlob: (alt: { relativeDirPath: string; relativeFilePath: string }) => string,
  outputRoot: string,
): Promise<string[]> => {
  if (primaryFilePaths.length > 0) {
    return primaryFilePaths;
  }
  if (alternativeRoots) {
    return await findFilesByGlobs(alternativeRoots.map(buildAltGlob), { cwd: outputRoot });
  }
  return [];
};

/**
 * A project-root-relative glob for a file a tool keeps at a fixed path, joined
 * with `/` because a glob is always posix-separated.
 *
 * Relative because the root goes to `findFilesByGlobs` as `cwd` rather than into
 * the pattern: a project directory named `project(a)` or `project{a,b}` would
 * otherwise be read as a glob and match nothing at all — and on a `--delete`
 * sweep an empty result reads as "every source was removed", so rulesync would
 * delete generated files it can no longer regenerate and report success.
 */
const rootRelativeGlob = (...segments: Array<string | undefined>): string =>
  posix.join(...segments.filter((segment) => segment !== undefined).map(toPosixPath));

/**
 * Keep only the fenced part of a rule a `preserveUnmanagedRuleContent` run
 * wrote, so `import` does not copy hand-written content outside the fence into
 * the rulesync source, where the next `generate` would write it a second time
 * inside the fence. A rule without a complete fence is returned unchanged.
 */
const extractFencedRule = (rulesyncRule: RulesyncRule): RulesyncRule => {
  const fenced = extractRuleManagedBlock(rulesyncRule.getBody());
  if (fenced === undefined) {
    return rulesyncRule;
  }
  return new RulesyncRule({
    outputRoot: rulesyncRule.getOutputRoot(),
    relativeDirPath: rulesyncRule.getRelativeDirPath(),
    relativeFilePath: rulesyncRule.getRelativeFilePath(),
    frontmatter: rulesyncRule.getFrontmatter(),
    body: fenced.trim(),
    validate: false,
  });
};

/**
 * Drop the Codex review section the `checks` feature keeps in the root
 * `AGENTS.md` (`codex-review-section.ts`), so importing the file as a rule does
 * not copy the checks into the rule body, where the next `generate` would write
 * them a second time. The section is imported as checks instead.
 */
const withoutCodexReviewSection = ({
  toolRule,
  rulesyncRule,
  logger,
}: {
  toolRule: ToolRule;
  rulesyncRule: RulesyncRule;
  logger: Logger;
}): RulesyncRule => {
  if (!toolRule.mayHoldCodexReviewSection()) {
    return rulesyncRule;
  }
  const malformed = describeMalformedCodexReviewSection(rulesyncRule.getBody());
  if (malformed !== undefined) {
    // Which lines are the section's cannot be told, so nothing is dropped;
    // the next generate refuses to write a root rule holding the markers, so
    // the user is told twice to fix them.
    logger.warn(
      `Imported ${stripControlCharacters(toolRule.getRelativePathFromCwd())} whole, Codex review section markers included: ${malformed}.`,
    );
    return rulesyncRule;
  }
  const rest = removeCodexReviewSection(rulesyncRule.getBody());
  if (rest === undefined) {
    return rulesyncRule;
  }
  return new RulesyncRule({
    outputRoot: rulesyncRule.getOutputRoot(),
    relativeDirPath: rulesyncRule.getRelativeDirPath(),
    relativeFilePath: rulesyncRule.getRelativeFilePath(),
    frontmatter: rulesyncRule.getFrontmatter(),
    body: rest.trim(),
    validate: false,
  });
};

const isRootRule = (rule: RulesyncRule): boolean =>
  Boolean(rule.getFrontmatter().root || rule.getFrontmatter().localRoot);

/**
 * The directory holding the `.git` entry that marks another git repository
 * above a nested-rule candidate, or `undefined` when there is none below the
 * project root. A workspace may hold separate clones (a `.git` directory) or
 * worktrees and submodules (a `.git` file); their instruction files are not
 * subprojects of the project being imported. The project root itself is exempt
 * because it normally holds the repository's own `.git`.
 */
async function findNestedGitRepository({
  directory,
  rootDir,
  cache,
}: {
  directory: string;
  rootDir: string;
  cache: Map<string, string | undefined>;
}): Promise<string | undefined> {
  if (cache.has(directory)) {
    return cache.get(directory);
  }
  const parent = dirname(directory);
  const repository =
    directory !== rootDir && parent !== directory
      ? (await fileExists(join(directory, ".git")))
        ? directory
        : await findNestedGitRepository({ directory: parent, rootDir, cache })
      : undefined;
  cache.set(directory, repository);
  return repository;
}

/**
 * Whether a directory holds a `.git` entry, read the way
 * {@link findNestedGitRepository} reads it (`stat`: a directory, a file, or a
 * link to either; an entry that cannot be read does not count), but
 * synchronously, for the glob walk's directory hook.
 */
function holdsGitEntrySync(directory: string): boolean {
  try {
    return statSync(join(directory, ".git"), { throwIfNoEntry: false }) !== undefined;
  } catch {
    return false;
  }
}

/** How many skipped nested repositories one import log line names. */
const MAX_LISTED_SKIPPED_REPOSITORIES = 10;

/**
 * Whether the nested scan could have matched a file below `relativeDirPath`,
 * going by the hidden directories on the way to it. The walk enters hidden
 * directories for the targets whose rules live in one (`<dir>/.trae/rules`),
 * and every such target ignores a rules directory below any other hidden
 * directory, so a repository under `.build/checkouts` or `.terraform/modules`
 * holds nothing the scan would import. Saying that it was skipped would
 * report, for every checkout a build tool keeps, a decision that was never
 * there to make.
 *
 * The one hidden stretch a match can lie in is the tool's own rules directory
 * (`ownedDirPath`) below an ordinary directory, with nothing hidden under it,
 * and, for a scan that reads only the direct children of that directory
 * (`ownedDirDirectChildrenOnly`), nothing at all under it.
 */
function nestedMatchPossibleBelow({
  relativeDirPath,
  ownedDirPath,
  ownedDirDirectChildrenOnly = false,
}: {
  relativeDirPath: string;
  ownedDirPath: string | undefined;
  ownedDirDirectChildrenOnly?: boolean;
}): boolean {
  const segments = toPosixPath(relativeDirPath).split("/");
  const hiddenIndex = segments.findIndex((segment) => segment.startsWith("."));
  if (hiddenIndex === -1) {
    return true;
  }
  // No rules directory to be inside of, or the project root's own, which is
  // read as the tool's `nonRoot` directory rather than by this scan.
  if (ownedDirPath === undefined || hiddenIndex === 0) {
    return false;
  }
  const ownedSegments = toPosixPath(ownedDirPath).split("/");
  if (ownedDirDirectChildrenOnly && segments.length - hiddenIndex > ownedSegments.length) {
    return false;
  }
  return segments
    .slice(hiddenIndex)
    .every((segment, index) =>
      index < ownedSegments.length ? segment === ownedSegments[index] : !segment.startsWith("."),
    );
}

export class RulesProcessor extends FeatureProcessor {
  private readonly toolTarget: RulesProcessorToolTarget;
  private readonly simulateCommands: boolean;
  private readonly simulateSubagents: boolean;
  private readonly simulateSkills: boolean;
  private readonly language: Language | undefined;
  private readonly deriveSubprojectPathFromGlobs: boolean;
  private readonly global: boolean;

  protected override isGlobalScope(): boolean {
    return this.global;
  }

  protected override sweepsThroughInRootLinks(): boolean {
    return this.global;
  }
  private readonly getFactory: GetFactory;
  private readonly skills?: RulesyncSkill[];
  private readonly featureOptions?: FeatureOptions;
  private readonly deleteOrphans: boolean;
  private readonly preserveUnmanagedContent: boolean;
  private readonly claudecodeRulesCoTarget: ClaudecodeRulesCoTarget | undefined;
  private readonly sharesOutputRootWithAmp: boolean;
  /**
   * Whether the last `loadRulesyncFiles` call's `include` option left out a
   * rule that targets this tool.
   */
  private includeNarrowedSelection = false;
  /**
   * The `localRoot` body the last `convertRulesyncFilesToToolFiles` call
   * appended to the root file (`append-to-root`), if any.
   */
  private appendedLocalRootBody: string | undefined;
  /** The source path of every loaded rule that was fetched from a source (`.curated/`). */
  private readonly curatedRulePaths = new WeakMap<RulesyncRule, string>();
  private unreadableSourceFilePaths = new Set<string>();

  override listUnreadableSourceFilePaths(): string[] {
    return [...this.unreadableSourceFilePaths];
  }

  /** The selection names of the fetched rules that would not load (see `loadFetchedSource`). */
  private readonly leftOutRuleNames = new Set<string>();

  constructor({
    outputRoot = process.cwd(),
    inputRoots,
    toolTarget,
    simulateCommands = false,
    simulateSubagents = false,
    simulateSkills = false,
    language,
    deriveSubprojectPathFromGlobs = false,
    global = false,
    getFactory = defaultGetFactory,
    skills,
    featureOptions,
    delete: deleteOrphans = false,
    preserveUnmanagedContent = false,
    claudecodeRulesCoTarget,
    sharesOutputRootWithAmp = false,
    dryRun = false,
    logger,
  }: {
    outputRoot?: string;
    inputRoots?: readonly [string, ...string[]] | readonly string[];
    toolTarget: ToolTarget;
    global?: boolean;
    simulateCommands?: boolean;
    simulateSubagents?: boolean;
    simulateSkills?: boolean;
    /**
     * The root `language` key of `rulesync.jsonc`. Claude Code targets get it
     * as a native setting; every other target gets a prompt block appended to
     * the generated root rule file. Unset leaves both alone.
     */
    language?: Language;
    /**
     * Resolve `agentsmd.subprojectPath` from `globs` for every non-root rule
     * loaded from the source trees (the `deriveSubprojectPathFromGlobs` config
     * option). Applied where the rules are read, so every target sees the same
     * resolved path.
     */
    deriveSubprojectPathFromGlobs?: boolean;
    getFactory?: GetFactory;
    skills?: RulesyncSkill[];
    featureOptions?: FeatureOptions;
    /**
     * Whether the run sweeps orphaned tool files (the `delete` config option).
     * Only consulted to decide which leftover root files `includeRoot: false`
     * has to report during conversion: with `delete` on, the sweep removes the
     * project-root `CLAUDE.md` / `CLAUDE.local.md` and reports the rest.
     */
    delete?: boolean;
    /**
     * Fence the generated body of every root rule file and keep the content
     * outside the fence (the `preserveUnmanagedRuleContent` config option).
     */
    preserveUnmanagedContent?: boolean;
    /**
     * Set when the `claudecode` target writes rules into this output root (see
     * {@link ClaudecodeRulesCoTarget}). Only a target whose tool also reads
     * `.claude/rules/` (`meta.readsClaudecodeRulesDir`) consults it.
     */
    claudecodeRulesCoTarget?: ClaudecodeRulesCoTarget;
    /**
     * Set when the `amp` target writes project rules into this output root
     * too. A file both write (`.agents/memories/<name>.md` of `agentsmd`) then
     * gets Amp's form, whichever of the two writes it last.
     */
    sharesOutputRootWithAmp?: boolean;
    dryRun?: boolean;
    logger: Logger;
  }) {
    super({ outputRoot, inputRoots, dryRun, logger });
    const result = v.safeParse(RulesProcessorToolTargetSchema, toolTarget);
    if (!result.success) {
      throw new Error(
        `Invalid tool target for RulesProcessor: ${toolTarget}. ${formatError(result.error)}`,
      );
    }
    this.toolTarget = result.data;
    this.global = global;
    this.simulateCommands = simulateCommands;
    this.simulateSubagents = simulateSubagents;
    this.simulateSkills = simulateSkills;
    this.language = language;
    this.deriveSubprojectPathFromGlobs = deriveSubprojectPathFromGlobs;
    this.getFactory = getFactory;
    this.skills = skills;
    this.featureOptions = featureOptions;
    this.deleteOrphans = deleteOrphans;
    this.preserveUnmanagedContent = preserveUnmanagedContent;
    this.claudecodeRulesCoTarget = claudecodeRulesCoTarget;
    this.sharesOutputRootWithAmp = sharesOutputRootWithAmp;
  }

  /**
   * Print the target's generate-only warnings about files already in the
   * project (see `getGenerateWarnings` on the rule class). Called by `generate`
   * only, not by `convert` or `doctor`, whose output those warnings do not fit.
   * The scan is shared through `scans`, keyed by the hook and the output root,
   * so targets with the same hook (`qoder` and `qodercn`) walk the tree and
   * print the warnings once per run.
   */
  async warnForGenerate(scans: Map<unknown, Map<string, Promise<string[]>>>): Promise<void> {
    const hook = this.getFactory(this.toolTarget).class.getGenerateWarnings;
    if (hook === undefined) {
      return;
    }
    let byOutputRoot = scans.get(hook);
    if (byOutputRoot === undefined) {
      byOutputRoot = new Map();
      scans.set(hook, byOutputRoot);
    }
    const key = `${this.global ? "global" : "project"}:${this.outputRoot}`;
    if (byOutputRoot.has(key)) {
      return;
    }
    const toolRuleClass = this.getFactory(this.toolTarget).class;
    // These warnings are advisory: a scan that fails (an unreadable directory
    // makes the glob walk throw) must not fail the generate, so it is logged
    // at debug level and treated as finding nothing.
    const scan = (async () => {
      try {
        return await hook.call(toolRuleClass, {
          outputRoot: this.outputRoot,
          global: this.global,
        });
      } catch (error) {
        this.logger.debug(
          `Skipped the ${this.toolTarget} generate-time file scan under ${this.outputRoot}: ${formatError(error)}`,
        );
        return [];
      }
    })();
    byOutputRoot.set(key, scan);
    for (const warning of await scan) {
      this.logger.warn(warning);
    }
  }

  async convertRulesyncFilesToToolFiles(rulesyncFiles: RulesyncFile[]): Promise<ToolFile[]> {
    const rulesyncRules = rulesyncFiles.filter(
      (file): file is RulesyncRule => file instanceof RulesyncRule,
    );

    this.appendedLocalRootBody = undefined;
    const alignedRules = this.alignRulesyncRules(rulesyncRules);
    const factory = this.getFactory(this.toolTarget);
    const { meta } = factory;
    this.warnForIncludeRootOption(meta);
    for (const warning of factory.class.getRuleOptionWarnings?.(alignedRules) ?? []) {
      this.logger.warn(warning);
    }
    const emittedRules = this.omitsRootFiles()
      ? await this.dropRootRules(alignedRules)
      : alignedRules;

    // Separate localRoot rules from normal rules
    const localRootRules = emittedRules.filter((rule) => rule.getFrontmatter().localRoot);
    const nonLocalRootRules = emittedRules.filter((rule) => !rule.getFrontmatter().localRoot);

    const allConvertedRules = nonLocalRootRules
      .map((rulesyncRule) => {
        if (!factory.class.isTargetedByRulesyncRule(rulesyncRule)) {
          return null;
        }
        const reservedOutput = rulesyncRule.getFrontmatter().root
          ? undefined
          : this.getClineNonRuleOutputDir(rulesyncRule.getRelativeFilePath());
        if (reservedOutput !== undefined) {
          const { reserved, spelling } = reservedOutput;
          const sourcePath =
            this.curatedRulePaths.get(rulesyncRule) ?? rulesyncRule.getRelativePathFromCwd();
          const separateDirectoryNote =
            spelling === reserved
              ? ""
              : ` With --delete, earlier output in ${quoteForLog(`${CLINERULES_DIR}/${spelling}/`)} can be removed if it is a separate directory.`;
          warnOnceWithFallback(
            this.logger,
            `Skipping rule ${quoteForLog(toPosixPath(sourcePath))} for Cline: ${CLINERULES_DIR}/${reserved}/ is reserved for other Cline features. The rules feature does not remove earlier output there.${separateDirectoryNote}`,
          );
          return null;
        }
        const toolRule = factory.class.fromRulesyncRule({
          outputRoot: this.outputRoot,
          rulesyncRule,
          validate: true,
          global: this.global,
        });
        return { toolRule, rulesyncRule };
      })
      .filter((rule): rule is RuleConversion => rule !== null);
    const convertedRules = await this.leaveRulesToClaudecode({
      convertedRules: allConvertedRules,
      factory,
    });

    const outputPathCounts = countOutputPaths(convertedRules);
    this.mergeRulesByOutputPath({
      convertedRules,
      collisionPolicy: meta.collisionPolicy ?? "preserve",
    });
    // Only now: the frontmatter would keep rules that share a path from being
    // composed. Amp has one gate per file, so a composed file gets none.
    for (const conversion of convertedRules) {
      if (outputPathCounts.get(conversion.toolRule.getFilePath()) === 1) {
        this.useAmpContentForSharedFile(conversion);
      }
    }
    const toolRules = convertedRules.map(({ toolRule }) => toolRule);

    this.applyLocalRootRules({ toolRules, localRootRules, factory });

    // Taken before the root sections run, which may append root mirrors; the
    // registrar is called after them so each file's byte length is final
    // (Takt's `assistant.init_files` limits are checked on it).
    const registrableRules = [...toolRules];

    this.applyRootRuleSections({ toolRules, factory, convertedRules });

    const extraFiles = await this.buildMcpInstructionFiles({ toolRules: registrableRules, meta });

    extraFiles.push(...(await this.buildLanguageSettingsFiles()));

    const outputFiles = [...toolRules, ...extraFiles];
    if (this.preserveUnmanagedContent) {
      // Root rule files (and the personal local-root files and root mirrors,
      // which are root rules too) are the single shared files a person edits
      // by hand; per-rule files in a rules directory stay wholly rulesync's.
      for (const file of outputFiles) {
        if (file instanceof ToolRule && file.isRoot()) {
          file.enableUnmanagedContentPreservation();
        }
      }
    }
    this.warnForOutputPathCollisions({ outputFiles, convertedRules });
    await this.warnForDeactivatedImportOnlyRoots({ toolRules, factory });
    await this.warnForToolGenerationWarnings({ toolRules, factory });
    await this.warnForInstructionBudget({ toolRules, meta });
    return outputFiles;
  }

  /**
   * Give a non-root file the `amp` target also writes the content Amp gives it.
   * Amp puts the rule's `globs` into frontmatter, as the gate it loads the file
   * by; written without it by the other target, the file would change on every
   * generate, never pass `--check`, and lose the gate when that target comes
   * last. A tool that reads the plain file only sees the globs above it.
   */
  private useAmpContentForSharedFile({ toolRule, rulesyncRule }: RuleConversion): void {
    if (
      !this.sharesOutputRootWithAmp ||
      this.global ||
      toolRule.isRoot() ||
      toolRule.getFileContent().trim() !== rulesyncRule.getBody().trim() ||
      !AmpRule.isTargetedByRulesyncRule(rulesyncRule)
    ) {
      return;
    }
    const ampRule = AmpRule.fromRulesyncRule({ outputRoot: this.outputRoot, rulesyncRule });
    if (!ampRule.isRoot() && ampRule.getFilePath() === toolRule.getFilePath()) {
      toolRule.setFileContent(ampRule.getFileContent());
    }
  }

  /**
   * Whether `.claude/rules/` already holds the file claudecode writes for the
   * rule, with the same content.
   */
  private async hasClaudecodeRuleOnDisk(rulesyncRule: RulesyncRule): Promise<boolean> {
    const expected = ClaudecodeRule.fromRulesyncRule({
      outputRoot: this.outputRoot,
      rulesyncRule,
      validate: false,
    });
    const content = await readFileContentOrNull(expected.getFilePath());
    return content !== null && content === addTrailingNewline(expected.getFileContent());
  }

  /**
   * Drop the non-root rules the `claudecode` target writes to `.claude/rules/`
   * in the same output root, for a tool that reads that directory itself
   * (`meta.readsClaudecodeRulesDir`, Amp): its own copy under its non-root
   * directory, referenced from the root file, would load each rule twice.
   * Project scope only. A rule is left to claudecode only when claudecode
   * writes it there: it targets claudecode, opts into no other claudecode
   * channel, gates it on the rule's own `globs` (no differing
   * `claudecode.paths`), and is selected by claudecode's `include` rules
   * option. Rules in
   * a subdirectory stay, since the tool is documented to read the directory
   * only, and a rule with `agentsmd.subprojectPath` stays in its subtree file.
   */
  private async leaveRulesToClaudecode({
    convertedRules,
    factory,
  }: {
    convertedRules: RuleConversion[];
    factory: ToolRuleFactory;
  }): Promise<RuleConversion[]> {
    const coTarget = this.claudecodeRulesCoTarget;
    if (!factory.meta.readsClaudecodeRulesDir || this.global || coTarget === undefined) {
      return convertedRules;
    }
    const nonRootDirPath = factory.class.getSettablePaths({ global: false }).nonRoot
      ?.relativeDirPath;
    if (nonRootDirPath === undefined) {
      return convertedRules;
    }
    let includedNames: Set<string> | undefined;
    try {
      const names = resolveIncludedRuleNames(coTarget.featureOptions);
      includedNames = names === undefined ? undefined : new Set(names);
    } catch {
      // claudecode's own run reports invalid options; keep every rule here.
      return convertedRules;
    }

    const leftRules: RulesyncRule[] = [];
    const keptRules: RuleConversion[] = [];
    for (const convertedRule of convertedRules) {
      const { toolRule, rulesyncRule } = convertedRule;
      const leave =
        !toolRule.isRoot() &&
        toolRule.getRelativeDirPath() === nonRootDirPath &&
        dirname(toPosixPath(rulesyncRule.getRelativeFilePath())) === "." &&
        ClaudecodeRule.writesModularRuleGatedByGlobs(rulesyncRule) &&
        (includedNames === undefined || includedNames.has(getRuleSelectionName(rulesyncRule))) &&
        (coTarget.onlyFilesOnDisk !== true || (await this.hasClaudecodeRuleOnDisk(rulesyncRule)));
      if (leave) {
        leftRules.push(rulesyncRule);
      } else {
        keptRules.push(convertedRule);
      }
    }
    if (leftRules.length > 0) {
      const nonRootDir = toPosixPath(nonRootDirPath);
      this.logger.info(
        `${this.toolTarget} also reads the claudecode target's .claude/rules/, so ${leftRules.length} non-root rule(s) are not written to ${nonRootDir}/ or referenced from the root file, to avoid loading them twice: ${formatRulePaths(leftRules)}`,
      );
    }
    return keptRules;
  }

  /** Print the tool's own generate warnings (`getGenerationWarnings`). */
  private async warnForToolGenerationWarnings({
    toolRules,
    factory,
  }: {
    toolRules: ToolRule[];
    factory: ToolRuleFactory;
  }): Promise<void> {
    const warnings =
      (await factory.class.getGenerationWarnings?.({
        toolRules,
        outputRoot: this.outputRoot,
        global: this.global,
      })) ?? [];
    for (const warning of warnings) {
      this.logger.warn(warning);
    }
  }

  /**
   * Warn when a generated project instruction chain exceeds the tool's byte
   * budget (`meta.projectInstructionBudget`); see
   * {@link findProjectInstructionBudgetFindings} for what is measured. Global
   * scope is not checked because Codex loads the personal `~/.codex/AGENTS.md`
   * outside the project budget.
   */
  private async warnForInstructionBudget({
    toolRules,
    meta,
  }: {
    toolRules: ToolRule[];
    meta: ToolRuleFactory["meta"];
  }): Promise<void> {
    const budget = meta.projectInstructionBudget;
    if (budget === undefined || this.global) {
      return;
    }
    const findings = await findProjectInstructionBudgetFindings({
      toolTarget: this.toolTarget,
      budget,
      outputRoot: this.outputRoot,
      // Measure what is written: the writer normalizes the trailing newline.
      files: toolRules.map((rule) =>
        toInstructionBudgetFile(rule, addTrailingNewline(rule.getFileContent())),
      ),
    });
    for (const { message, remedy } of findings) {
      this.logger.warn(remedy === undefined ? message : `${message} ${remedy}`);
    }
  }

  /**
   * Handle localRoot rules (only in non-global mode and when enabled). Mutates
   * `toolRules` in place.
   */
  private applyLocalRootRules({
    toolRules,
    localRootRules,
    factory,
  }: {
    toolRules: ToolRule[];
    localRootRules: RulesyncRule[];
    factory: ToolRuleFactory;
  }): void {
    const includeLocalRoot = resolveBooleanRulesOption({
      options: this.featureOptions,
      key: "includeLocalRoot",
    });
    if (localRootRules.length === 0 || this.global || !includeLocalRoot) {
      return;
    }
    const localRootRule = localRootRules[0];
    if (localRootRule && factory.class.isTargetedByRulesyncRule(localRootRule)) {
      this.handleLocalRootRule(toolRules, localRootRule, factory);
    }
  }

  /**
   * Non-root rules of some tools are not auto-loaded; the tool's MCP feature
   * registers them in its shared config's `instructions` key (Takt: the rules
   * feature lists them in `assistant.init_files`). The root rule is
   * auto-loaded and never registered. Global scope opt-in via
   * `mcpInstructionsRegistrarGlobal`.
   */
  private async buildMcpInstructionFiles({
    toolRules,
    meta,
  }: {
    toolRules: ToolRule[];
    meta: ToolRuleFactory["meta"];
  }): Promise<ToolFile[]> {
    if (!meta.mcpInstructionsRegistrar || (this.global && !meta.mcpInstructionsRegistrarGlobal)) {
      return [];
    }
    const registeredRules = toolRules.filter(
      (rule) => !rule.isRoot() && !rule.isExcludedFromRootReferences(),
    );
    const toInstructionPath = (rule: ToolRule): string =>
      toPosixPath(join(rule.getRelativeDirPath(), rule.getRelativeFilePath()));
    const instructionPaths = registeredRules.map(toInstructionPath);
    const instructionByteLengths = new Map(
      registeredRules.map((rule) => [
        toInstructionPath(rule),
        Buffer.byteLength(rule.getFileContent(), "utf8"),
      ]),
    );
    // The registrar runs even with an empty list: it owns the managed subset
    // of the `instructions` array, so deleting the LAST non-root rule must
    // still clear its stale registrations (the registrar itself avoids
    // creating a config file just to hold an empty payload).
    const registered = await meta.mcpInstructionsRegistrar.fromInstructions({
      outputRoot: this.outputRoot,
      instructions: instructionPaths,
      instructionByteLengths,
      validate: true,
      global: this.global,
      logger: this.logger,
    });
    return registered ? [registered] : [];
  }

  /**
   * Prepend the reference and conventions sections to the root rule content.
   * Mutates the root rule in place.
   */
  private applyRootRuleSections({
    toolRules,
    factory,
    convertedRules,
  }: {
    toolRules: ToolRule[];
    factory: ToolRuleFactory;
    convertedRules: RuleConversion[];
  }): void {
    const { meta } = factory;
    // Fixed-root targets were collapsed by mergeRulesByOutputPath. Targets that
    // keep multiple native paths emit those ToolRules as non-root, so at most
    // one root rule can survive here.
    const rootRule = toolRules.find((rule) => rule.isRoot());
    if (!rootRule) {
      this.appendLanguageBlockToRootSourceRules({ convertedRules });
      return;
    }

    const referenceSection = this.generateReferenceSectionFromMeta(meta, toolRules);

    const conventionsSection = meta.additionalConventions
      ? this.generateAdditionalConventionsSectionFromMeta(meta)
      : "";

    const assembledContent = referenceSection + conventionsSection + rootRule.getFileContent();
    // Appended last so the block closes the file (and its root mirrors) after
    // every section rulesync composes, never between them.
    const promptLanguage = this.getPromptBlockLanguage();
    const newContent =
      promptLanguage === undefined
        ? assembledContent
        : appendLanguageBlock({ content: assembledContent, language: promptLanguage });
    rootRule.setFileContent(newContent);

    const rootMirror = factory.class.getRootMirror?.();
    if (rootMirror && !this.global) {
      toolRules.push(
        ...rootMirror.getMirrorFiles({
          outputRoot: this.outputRoot,
          rootRule,
          content: newContent,
        }),
      );
    }
  }

  /**
   * The language delivered as a prompt block, or `undefined` when none is:
   * `language` is unset, or the target is Claude Code, which has a native
   * `language` setting (see {@link ClaudecodeLanguageSettings}) and so gets
   * no block in its root file.
   */
  private getPromptBlockLanguage(): Language | undefined {
    return this.isClaudecodeTarget() ? undefined : this.language;
  }

  /**
   * `includeRoot: false` on the `claudecode` target (project scope only)
   * drops the root `CLAUDE.md` and the personal `CLAUDE.local.md`, keeping the
   * non-root `.claude/rules/*.md`. Claude Code falls back to `AGENTS.md` only
   * when none of `CLAUDE.md`, `.claude/CLAUDE.md` or `CLAUDE.local.md` exists,
   * so emitting either root file would shadow an `AGENTS.md` written by another
   * target. With `delete` on, stale root files are swept by the regular orphan
   * deletion because they are no longer part of the generated output; without
   * it, conversion warns about them instead. Global scope keeps the
   * root file: `~/.claude/CLAUDE.md` never shadows `AGENTS.md`, and Claude Code
   * reads no global `AGENTS.md` to fall back to. `claudecode-legacy` is not
   * covered: its `.claude/memories/*.md` are only reachable through the
   * references listed in the root file.
   * @see https://code.claude.com/docs/en/memory#when-claude-code-reads-agents-md
   */
  private omitsRootFiles(): boolean {
    return (
      this.toolTarget === "claudecode" &&
      !this.global &&
      !resolveBooleanRulesOption({ options: this.featureOptions, key: "includeRoot" })
    );
  }

  /**
   * Warn when `includeRoot: false` is set where it has no effect, or where it
   * silently disables another option that writes into the root file.
   */
  private warnForIncludeRootOption(meta: ToolRuleFactory["meta"]): void {
    if (resolveBooleanRulesOption({ options: this.featureOptions, key: "includeRoot" })) {
      return;
    }
    if (this.toolTarget !== "claudecode") {
      this.logger.warn(
        `The rules option \`includeRoot\` is only supported by the claudecode target; ignoring it for ${this.toolTarget}.`,
      );
      return;
    }
    if (this.global) {
      this.logger.warn(
        "The rules option `includeRoot: false` has no effect in global mode: ~/.claude/CLAUDE.md does not shadow AGENTS.md, so it is still generated.",
      );
      return;
    }
    const mode = resolveRuleDiscoveryMode({
      defaultMode: meta.ruleDiscoveryMode,
      options: this.featureOptions,
    });
    if (mode !== "auto") {
      this.logger.warn(
        "The rules option `ruleDiscoveryMode` has no effect with `includeRoot: false` on claudecode: the rule references it adds are written into CLAUDE.md, which is not generated.",
      );
    }
  }

  /**
   * Drop the root and local-root rules for `includeRoot: false`, reporting what
   * would otherwise go unnoticed: a dropped rule no other target emits, and a
   * root file on disk that keeps shadowing `AGENTS.md`. With `delete` on, the
   * orphan sweep removes the project-root files and reports the rest itself
   * (see {@link loadToolFiles}), so conversion only reports them when no sweep
   * runs.
   */
  private async dropRootRules(rules: RulesyncRule[]): Promise<RulesyncRule[]> {
    this.warnForClaudecodeOnlyRootRules(rules.filter(isRootRule));
    if (!this.deleteOrphans || !this.mayRemoveOrphans()) {
      await this.warnForShadowingRootFiles({ includePrimaryRoots: true });
    }
    return rules.filter((rule) => !isRootRule(rule));
  }

  /**
   * A root or local-root rule that targets `claudecode` alone is dropped by
   * `includeRoot: false`, and no other target writes it either, so its content
   * would end up nowhere without a word.
   */
  private warnForClaudecodeOnlyRootRules(rootRules: RulesyncRule[]): void {
    for (const rule of rootRules) {
      const targets = rule.getFrontmatter().targets ?? ["*"];
      if (targets.length === 0 || !targets.every((target) => target === "claudecode")) {
        continue;
      }
      this.logger.warn(
        `${stripControlCharacters(rule.getRelativeFilePath())} is a root rule that targets only claudecode, so \`includeRoot: false\` drops it and no target generates its content. Add the target that writes AGENTS.md to its \`targets\`, or turn it into a non-root rule.`,
      );
    }
  }

  /**
   * With `includeRoot: false`, a root file still on disk keeps Claude Code
   * from reading `AGENTS.md`: a project-root `CLAUDE.md` or `CLAUDE.local.md`
   * (`includePrimaryRoots`), which only the `delete` sweep removes, and a
   * hand-authored `.claude/CLAUDE.md` at an alternative location, which
   * Rulesync never writes and so never deletes. `.claude/CLAUDE.local.md` is
   * not checked: it is not one of the files that shadow `AGENTS.md`.
   * @see https://code.claude.com/docs/en/memory#when-claude-code-reads-agents-md
   */
  private async warnForShadowingRootFiles({
    includePrimaryRoots,
  }: {
    includePrimaryRoots: boolean;
  }): Promise<void> {
    const factory = this.getFactory(this.toolTarget);
    const settablePaths = factory.class.getSettablePaths({ global: this.global });
    const primaryDirPath = settablePaths.root?.relativeDirPath ?? ".";
    const primaryFileNames =
      includePrimaryRoots && settablePaths.root
        ? [
            settablePaths.root.relativeFilePath,
            ...(factory.meta.localRootFileName ? [factory.meta.localRootFileName] : []),
          ]
        : [];
    const primaryGlobs = primaryFileNames.map((fileName) =>
      rootRelativeGlob(primaryDirPath, fileName),
    );
    const alternativeGlobs = (settablePaths.alternativeRoots ?? []).map((alt) =>
      rootRelativeGlob(alt.relativeDirPath, alt.relativeFilePath),
    );
    const primaryFilePaths =
      primaryGlobs.length > 0 ? await findFilesByGlobs(primaryGlobs, { cwd: this.outputRoot }) : [];
    const alternativeFilePaths =
      alternativeGlobs.length > 0
        ? await findFilesByGlobs(alternativeGlobs, { cwd: this.outputRoot })
        : [];
    const filePaths = [...primaryFilePaths, ...alternativeFilePaths];
    if (filePaths.length === 0) {
      return;
    }
    const names = filePaths.map((filePath) =>
      stripControlCharacters(relative(this.outputRoot, filePath)),
    );
    const one = names.length === 1;
    const deleteHint =
      primaryFilePaths.length > 0
        ? " Enable `delete` to have Rulesync remove a project-root CLAUDE.md or CLAUDE.local.md itself."
        : "";
    this.logger.warn(
      `${names.join(", ")} still ${one ? "keeps" : "keep"} Claude Code from reading AGENTS.md although \`includeRoot: false\` is set for claudecode. Rulesync leaves ${one ? "it" : "them"} in place; remove ${one ? "it" : "them"} by hand once the content is covered by AGENTS.md.${deleteHint}`,
    );
  }

  private isClaudecodeTarget(): boolean {
    return this.toolTarget === "claudecode" || this.toolTarget === "claudecode-legacy";
  }

  /**
   * The language block for targets whose adapters never mark a ToolRule as
   * root: Cursor emits every rule as `.cursor/rules/*.mdc`, and the fixed-name
   * targets (Cline, Roo, Kiro, ...) file the `root: true` source beside the
   * others. The file produced from the `root: true` source is still the root
   * rule from the user's point of view, so it is the one that gets the block.
   * Nested rules never do. When several sources are marked `root: true`, only
   * the file built from the first one (in conversion order, which follows the
   * source order) carries the block: one instruction per target is the
   * contract, and a root-marking target gets exactly one as well.
   */
  private appendLanguageBlockToRootSourceRules({
    convertedRules,
  }: {
    convertedRules: RuleConversion[];
  }): void {
    const language = this.getPromptBlockLanguage();
    if (language === undefined) {
      return;
    }
    const firstRootSource = convertedRules.find(
      ({ rulesyncRule }) => rulesyncRule.getFrontmatter().root === true,
    );
    if (firstRootSource === undefined) {
      return;
    }
    const { toolRule } = firstRootSource;
    toolRule.setFileContent(appendLanguageBlock({ content: toolRule.getFileContent(), language }));
  }

  /**
   * Claude Code's native delivery of `language`: a patch to the settings file
   * instead of a prompt block. Empty for every other target and when
   * `language` is unset, so an unset key never touches the settings file.
   */
  private async buildLanguageSettingsFiles(): Promise<ToolFile[]> {
    if (this.language === undefined || !this.isClaudecodeTarget()) {
      return [];
    }
    return [
      await ClaudecodeLanguageSettings.fromLanguage({
        outputRoot: this.outputRoot,
        language: this.language,
        global: this.global,
      }),
    ];
  }

  private buildSkillList(skillClass: {
    isTargetedByRulesyncSkill: (rulesyncSkill: RulesyncSkill) => boolean;
    getSettablePaths: (options?: { global?: boolean }) => {
      relativeDirPath: string;
    };
  }): Array<{
    name: string;
    description: string;
    path: string;
  }> {
    if (!this.skills) return [];

    const toolRelativeDirPath = skillClass.getSettablePaths({
      global: this.global,
    }).relativeDirPath;
    return this.skills
      .filter((skill) => skillClass.isTargetedByRulesyncSkill(skill))
      .map((skill) => {
        const frontmatter = skill.getFrontmatter();
        // Use tool-specific relative path, not rulesync's path. It is written
        // into the generated root rule, so it uses forward slashes everywhere.
        const relativePath = toPosixPath(
          join(toolRelativeDirPath, skill.getDirName(), SKILL_FILE_NAME),
        );
        return {
          name: frontmatter.name,
          description: frontmatter.description,
          path: relativePath,
        };
      });
  }

  /**
   * Reconcile rules that resolve to the same output path.
   *
   * Multiple root fragments are composed for tools that emit a fixed root file.
   * The `fold` policy is for tools whose rules engine reads only one root file and
   * neither scans a modular rules directory nor follows references. For example,
   * dcode reads `.deepagents/AGENTS.md`, while Warp reads root or subdirectory
   * `AGENTS.md` files but never `.warp/memories/`. Those adapters must fold every
   * body into one instance because last-writer-wins would silently drop content.
   * Plain-Markdown adapters can opt into `compose` for colliding modular outputs.
   *
   * A generated root rule becomes the merge target when present. A `fold` group
   * without one uses its first rule. A group only composes when every rendered
   * fragment is plain Markdown — a fragment carrying its own frontmatter block
   * (e.g. Amp's `globs:` gate) would end up mid-body where the tool ignores it.
   * Root-involved collisions that cannot be composed safely fail; other
   * collisions remain separate and are reported by the final output-path check.
   * Mutates `convertedRules` in place.
   */
  private mergeRulesByOutputPath({
    convertedRules,
    collisionPolicy,
  }: {
    convertedRules: RuleConversion[];
    collisionPolicy: RuleCollisionPolicy;
  }): void {
    if (convertedRules.length <= 1) {
      return;
    }

    // Group rules by their output path and fold each group independently. Today
    // most folding tools emit a single path (all rules share `AGENTS.md`), but
    // Pi additionally routes `pi.systemPrompt: append` rules to a separate
    // `APPEND_SYSTEM.md`, so those must concatenate among themselves rather than
    // into the root file. Insertion order is preserved so source order is kept.
    const groups = new Map<string, RuleConversion[]>();
    for (const conversion of convertedRules) {
      const path = join(
        conversion.toolRule.getRelativeDirPath(),
        conversion.toolRule.getRelativeFilePath(),
      );
      const group = groups.get(path);
      if (group) {
        group.push(conversion);
      } else {
        groups.set(path, [conversion]);
      }
    }

    const survivors = new Set<RuleConversion>();
    for (const [path, group] of groups) {
      if (group.length === 1) {
        const conversion = group[0];
        if (conversion) {
          if (collisionPolicy === "fold") {
            conversion.toolRule.setFileContent(conversion.toolRule.getFileContent().trim());
          }
          survivors.add(conversion);
        }
        continue;
      }

      const rootConversion = group.find(({ toolRule }) => toolRule.isRoot());
      const hasSourceRoot = group.some(
        ({ rulesyncRule }) => rulesyncRule.getFrontmatter().root === true,
      );
      const { shouldCompose, sharedRootFrontmatter } = decideRuleComposition({
        group,
        collisionPolicy,
      });

      if (!shouldCompose && hasSourceRoot) {
        throw new Error(
          `Multiple generated rules resolve to output path '${path}' for target '${this.toolTarget}', but this target cannot safely compose a collision involving a root rule. Source rules: ${formatRulePaths(group.map(({ rulesyncRule }) => rulesyncRule))}`,
        );
      }

      if (!shouldCompose) {
        for (const conversion of group) {
          survivors.add(conversion);
        }
        continue;
      }

      const target = rootConversion ?? group[0];
      if (!target) {
        continue;
      }
      const ordered = [target, ...group.filter((rule) => rule !== target)];
      target.toolRule.setFileContent(
        composeRuleFragments({
          contents: ordered.map(({ toolRule }) => toolRule.getFileContent()),
          sharedFrontmatter: sharedRootFrontmatter,
        }),
      );
      survivors.add(target);
    }

    // Keep only each group's merge target; the others are now folded in.
    for (let i = convertedRules.length - 1; i >= 0; i--) {
      const conversion = convertedRules[i];
      if (conversion && !survivors.has(conversion)) {
        convertedRules.splice(i, 1);
      }
    }
  }

  private warnForOutputPathCollisions({
    outputFiles,
    convertedRules,
  }: {
    outputFiles: ToolFile[];
    convertedRules: RuleConversion[];
  }): void {
    const seen = new Map<string, ToolFile>();
    const describeSource = (file: ToolFile): string => {
      const source = convertedRules.find(({ toolRule }) => toolRule === file)?.rulesyncRule;
      return source
        ? formatRulePaths([source])
        : join(file.getRelativeDirPath(), file.getRelativeFilePath());
    };

    for (const file of outputFiles) {
      const path = join(file.getRelativeDirPath(), file.getRelativeFilePath());
      const key = path.toLowerCase();
      const previous = seen.get(key);
      if (previous) {
        const previousPath = join(previous.getRelativeDirPath(), previous.getRelativeFilePath());
        const pathDescription =
          previousPath === path
            ? `'${path}'`
            : `'${previousPath}' and '${path}' (compared case-insensitively, as on macOS and Windows)`;
        this.logger.warn(
          `Both ${describeSource(previous)} and ${describeSource(file)} generate to ${pathDescription}; the last one wins wherever they collide.`,
        );
      }
      seen.set(key, file);
    }
  }

  /**
   * Warn when this generate run is about to write a root rule file that will
   * make the tool stop reading paths it currently reads instead — Junie's
   * `.junie/rules/*.md` and `.junie/playbook.md` become unreachable the
   * moment `.junie/AGENTS.md` exists, since Junie reads the root file
   * exclusively once it is present. `importOnlyRoots` with
   * `onlyWhenRootAbsent` already models exactly this shape for import; this
   * reuses the same declaration so the
   * `generate` path — which never calls `loadToolFiles` and so never reached
   * the existing import-side warning — surfaces it too. Without this, a repo
   * that only ever runs `generate` never sees any warning: the deactivated
   * files stay on disk, untouched and not gitignored, silently unread.
   */
  private async warnForDeactivatedImportOnlyRoots({
    toolRules,
    factory,
  }: {
    toolRules: ToolRule[];
    factory: ToolRuleFactory;
  }): Promise<void> {
    const rootRule = toolRules.find((rule) => rule.isRoot());
    if (!rootRule) {
      return;
    }

    const settablePaths = factory.class.getSettablePaths({ global: this.global });
    const importOnlyRoots =
      "importOnlyRoots" in settablePaths ? settablePaths.importOnlyRoots : undefined;
    if (!importOnlyRoots || importOnlyRoots.length === 0) {
      return;
    }

    const existingPaths: string[] = [];
    for (const importOnlyRoot of importOnlyRoots) {
      // A root the tool prefers over its own root file keeps being read.
      if (importOnlyRoot.onlyWhenRootAbsent !== true || importOnlyRoot.outranksRoot === true) {
        continue;
      }
      const matchedPaths = await findFilesByGlobs(
        rootRelativeGlob(
          importOnlyRoot.relativeDirPath,
          importOnlyRoot.relativeFilePath ?? `*.${factory.meta.extension}`,
        ),
        { cwd: this.outputRoot, type: "file" },
      );
      existingPaths.push(...matchedPaths);
    }

    if (existingPaths.length === 0) {
      return;
    }

    const rootFileRelativePath = join(
      rootRule.getRelativeDirPath(),
      rootRule.getRelativeFilePath(),
    );
    const names = existingPaths.map((filePath) =>
      stripControlCharacters(relative(this.outputRoot, filePath)),
    );
    const listedNames = names.slice(0, MAX_LISTED_SKIPPED_IMPORT_ONLY_PATHS);
    const remainingCount = names.length - listedNames.length;
    this.logger.warn(
      `Writing ${stripControlCharacters(rootFileRelativePath)} for ${this.toolTarget} means ${listedNames.join(", ")}${remainingCount > 0 ? ` and ${remainingCount} more` : ""} will no longer be read. Run \`rulesync import --targets ${this.toolTarget}\` first to carry that content into ${RULESYNC_RULES_RELATIVE_DIR_PATH}, or delete ${listedNames.length === 1 ? "it" : "them"} once you have checked the content is already in the root file.`,
    );
  }

  /**
   * Handle localRoot rule generation based on tool target.
   * - `separate-local-file`: writes a dedicated `*.local.md` root file
   *   (claudecode/legacy: `./CLAUDE.local.md`, rovodev/dsh: `./AGENTS.local.md`)
   * - `append-to-root` (default): appends the body to the root file
   */
  private handleLocalRootRule(
    toolRules: ToolRule[],
    localRootRule: RulesyncRule,
    factory: ToolRuleFactory,
  ): void {
    const localRootBody = localRootRule.getBody();
    const { meta } = factory;

    if (meta.localRootMode === "separate-local-file" && meta.localRootFileName) {
      const localRule = this.buildLocalRootFile({
        factory,
        fileName: meta.localRootFileName,
        body: localRootBody,
      });
      if (localRule) {
        toolRules.push(localRule);
      }
      return;
    }

    const rootRule = toolRules.find((rule) => rule.isRoot());
    if (rootRule) {
      rootRule.setFileContent(rootRule.getFileContent() + "\n\n" + localRootBody);
      this.appendedLocalRootBody = localRootBody;
    }
  }

  private buildLocalRootFile({
    factory,
    fileName,
    body,
    relativeDirPath,
    localRoot = false,
  }: {
    factory: ToolRuleFactory;
    fileName: string;
    body: string;
    /** Where the file was found on import; defaults to the generation path. */
    relativeDirPath?: string;
    /** True when importing an existing local file back to a rulesync rule. */
    localRoot?: boolean;
  }): ToolRule | null {
    return (
      factory.class.buildLocalRootFile?.({
        outputRoot: this.outputRoot,
        global: this.global,
        fileName,
        body,
        relativeDirPath,
        localRoot,
      }) ?? null
    );
  }

  /**
   * Generate reference section based on meta configuration.
   */
  private generateReferenceSectionFromMeta(
    meta: ToolRuleFactory["meta"],
    toolRules: ToolRule[],
  ): string {
    const mode = resolveRuleDiscoveryMode({
      defaultMode:
        this.global && meta.ruleDiscoveryModeGlobal
          ? meta.ruleDiscoveryModeGlobal
          : meta.ruleDiscoveryMode,
      options: this.featureOptions,
    });
    switch (mode) {
      case "toon":
        return this.generateToonReferencesSection(toolRules);
      case "claudecode-legacy":
        return this.generateReferencesSection(toolRules);
      case "auto":
      default:
        return "";
    }
  }

  /**
   * Build the additional-conventions section by collecting per-feature sections
   * contributed by each feature processor. The rules feature only decides which
   * features contribute (based on meta + simulate flags) and concatenates them;
   * the section wording lives in each feature's `getSimulatedConventionSection`.
   */
  private generateAdditionalConventionsSectionFromMeta(meta: ToolRuleFactory["meta"]): string {
    const { additionalConventions } = meta;
    if (!additionalConventions) {
      return "";
    }

    const overview = `# Additional Conventions Beyond the Built-in Functions

As this project's AI coding tool, you must follow the additional conventions
below, in addition to the built-in functions.`;

    const sections: string[] = [overview];

    if (
      additionalConventions.commands &&
      this.simulateCommands &&
      CommandsProcessor.getToolTargetsSimulated().includes(this.toolTarget)
    ) {
      sections.push(CommandsProcessor.getSimulatedConventionSection());
    }

    if (
      additionalConventions.subagents &&
      this.simulateSubagents &&
      SubagentsProcessor.getToolTargetsSimulated().includes(this.toolTarget)
    ) {
      sections.push(SubagentsProcessor.getSimulatedConventionSection());
    }

    const skillsConfig = additionalConventions.skills;
    if (
      skillsConfig &&
      this.simulateSkills &&
      SkillsProcessor.getToolTargetsSimulated().includes(this.toolTarget)
    ) {
      sections.push(
        SkillsProcessor.getSimulatedConventionSection({
          skillList: this.buildSkillList(skillsConfig.skillClass),
        }),
      );
    }

    return sections.join("\n\n") + "\n\n";
  }

  async convertToolFilesToRulesyncFiles(toolFiles: ToolFile[]): Promise<RulesyncFile[]> {
    const toolRules = toolFiles.filter((file): file is ToolRule => file instanceof ToolRule);

    const rulesyncRules = toolRules.map((toolRule) => {
      // A tool's separate personal local-root file maps back to a canonical
      // `localRoot: true` rule instead of the tool class's regular mapping,
      // scoped to this tool so the personal content does not spread to other
      // tools' (possibly committed) root files on the next generate.
      if (toolRule.isLocalRoot()) {
        return this.withoutUnmanagedContent({
          toolRule,
          rulesyncRule: toolRule.toLocalRootRulesyncRule({ targets: [this.toolTarget] }),
        });
      }
      return this.withoutLanguageBlock({
        toolRule,
        rulesyncRule: this.withoutUnmanagedContent({
          toolRule,
          rulesyncRule: withoutCodexReviewSection({
            toolRule,
            rulesyncRule: toolRule.toRulesyncRule(),
            logger: this.logger,
          }),
        }),
      });
    });

    // Several tool files can derive the same rulesync file name — most easily
    // with the AGENTS.md standard's nested files, where every source is named
    // `AGENTS.md` and the rulesync name comes from the directory. The writer
    // overwrites, so without this the earlier rule disappears silently.
    // Keyed case-insensitively, because on a case-insensitive filesystem
    // `Docs.md` and `docs.md` are one file.
    const claimedBy = new Map<string, string>();
    for (const [index, rulesyncRule] of rulesyncRules.entries()) {
      const target = rulesyncRule.getRelativeFilePath();
      const source = join(
        toolRules[index]!.getRelativeDirPath(),
        toolRules[index]!.getRelativeFilePath(),
      );
      const previous = claimedBy.get(target.toLowerCase());
      if (previous === undefined) {
        claimedBy.set(target.toLowerCase(), source);
        continue;
      }
      // All three names come off the filesystem — a non-root rule's rulesync
      // name is the tool file's basename — so each is stripped before reaching
      // a terminal that would act on an embedded escape.
      this.logger.warn(
        `Both ${stripControlCharacters(previous)} and ${stripControlCharacters(source)} import to ${stripControlCharacters(join(RULESYNC_RULES_RELATIVE_DIR_PATH, target))} (compared case-insensitively, as on macOS and Windows); the last one wins wherever they collide.`,
      );
    }

    return rulesyncRules;
  }

  /**
   * See {@link extractFencedRule}. Only under `preserveUnmanagedRuleContent`:
   * without it a file that merely quotes the markers is imported whole. Warns
   * when the fence's end marker is taken from inside a code block, since the
   * text after that line is then left out.
   */
  private withoutUnmanagedContent({
    toolRule,
    rulesyncRule,
  }: {
    toolRule: ToolRule;
    rulesyncRule: RulesyncRule;
  }): RulesyncRule {
    if (!this.preserveUnmanagedContent) {
      return rulesyncRule;
    }
    const warning = toolRule.describeFencedImportWarning();
    if (warning !== undefined) {
      this.logger.warn(
        `${stripControlCharacters(displayPath({ filePath: toolRule.getFilePath() }))}: ${warning}`,
      );
    }
    return extractFencedRule(rulesyncRule);
  }

  /**
   * Drop the language block a previous `generate` appended, so that importing
   * a generated root file and generating again yields one block, not two.
   * Every imported rule is checked, not just root ones: Cursor and the
   * fixed-name targets import their root file as a non-root rule. The
   * `language` key itself lives in `rulesync.jsonc`, so nothing about the
   * detected language is carried into the rulesync rule — which is why the
   * strip is reported: a user who imports a file carrying the block and has
   * not set `language` would otherwise lose the instruction without a trace.
   * Once per file per run, since an import over several targets reads the
   * same root file for each of them.
   */
  private withoutLanguageBlock({
    toolRule,
    rulesyncRule,
  }: {
    toolRule: ToolRule;
    rulesyncRule: RulesyncRule;
  }): RulesyncRule {
    const body = rulesyncRule.getBody();
    const stripped = stripLanguageBlock(body);
    if (stripped === body) {
      return rulesyncRule;
    }
    // The path comes off the filesystem, so it is stripped before reaching a
    // terminal that would act on an embedded escape.
    const source = stripControlCharacters(
      join(toolRule.getRelativeDirPath(), toolRule.getRelativeFilePath()),
    );
    warnOnceWithFallback(
      this.logger,
      `Removed the answer-language block rulesync appends from ${source} on import; it is not kept in .rulesync/rules/. Set "language" in rulesync.jsonc to keep generating it.`,
    );
    return new RulesyncRule({
      outputRoot: rulesyncRule.getOutputRoot(),
      relativeDirPath: rulesyncRule.getRelativeDirPath(),
      relativeFilePath: rulesyncRule.getRelativeFilePath(),
      frontmatter: rulesyncRule.getFrontmatter(),
      body: stripped,
      validate: false,
    });
  }

  /**
   * Load rulesync rule files from a single source-tree's `rules/` (and
   * `rules/.curated/`) subtree. `sourceTree` is the source tree itself
   * (e.g. `/repo/.rulesync` or `/repo/.rulesync.local`), NOT its parent.
   *
   * Intra-tree behavior — the local-wins-over-curated rule and the
   * case-insensitive collision handling — is preserved from the previous
   * single-root implementation. See `loadRulesyncFiles` for how the
   * per-root results are combined into the effective set.
   */
  private async loadRulesyncFilesForRoot(sourceTree: string): Promise<RulesyncRule[]> {
    // Anchor `RulesyncRule` instances at the parent of the source tree so
    // that `getRelativePathFromCwd()` still renders paths like
    // `.rulesync/rules/foo.md` (or `.rulesync.local/rules/foo.md` for an
    // overlay tree) — matching the previous behavior exactly.
    const treeParent = dirname(sourceTree);
    const treeName = basename(sourceTree);
    const treeRulesDirPath = join(treeName, RULES_FEATURE_SUBDIR);
    const rulesyncOutputRoot = join(sourceTree, RULES_FEATURE_SUBDIR);
    const curatedOutputRoot = join(sourceTree, CURATED_RULES_FEATURE_SUBDIR);

    // Strict: a source directory symlinked at a tree that no longer resolves
    // would otherwise glob to nothing, which reads as "every rule was deleted"
    // — `--delete` then removes what it could not regenerate and the run still
    // reports success.
    const [rulesDirExists, curatedDirExists] = await Promise.all([
      directoryExistsStrict(rulesyncOutputRoot),
      directoryExistsStrict(curatedOutputRoot),
    ]);

    const [discoveredFiles, discoveredCuratedFiles] = await Promise.all([
      rulesDirExists ? findFilesByGlobs("**/*.md", { cwd: rulesyncOutputRoot }) : [],
      curatedDirExists ? findFilesByGlobs("**/*.md", { cwd: curatedOutputRoot }) : [],
    ]);

    const files = [...new Set([...discoveredFiles, ...discoveredCuratedFiles])];

    const localFiles = files.filter(
      (file) => !relative(rulesyncOutputRoot, file).startsWith(`.curated${sep}`),
    );
    // Keyed by case-folded path because a curated and a local file whose names
    // differ only in case collapse onto one file on macOS/Windows, so the
    // curated one cannot be emitted alongside the local one there.
    const localRelativePathsByIdentity = groupSpellingsByCaseFoldedIdentity(
      localFiles.map((file) => relative(rulesyncOutputRoot, file)),
    );

    const curatedFiles = files
      .filter((file) => relative(rulesyncOutputRoot, file).startsWith(`.curated${sep}`))
      .map((file) => ({ file, relativeFilePath: relative(curatedOutputRoot, file) }))
      .filter(({ relativeFilePath }) => {
        const spellings = localRelativePathsByIdentity.get(caseFoldIdentity(relativeFilePath));

        if (spellings === undefined) {
          return true;
        }

        // An exact match is the documented local-wins-over-curated flow and
        // stays silent; a case-only match is ambiguous enough to surface,
        // mirroring the warning the cross-root merge emits. The exact spelling
        // is preferred so an unrelated case variant sitting next to it does
        // not turn a plain override into a spurious collision warning.
        if (!spellings.includes(relativeFilePath)) {
          this.logger.warn(
            formatCuratedCaseCollisionWarning({
              artifactKind: "rule",
              entryNoun: "file",
              treeDirPath: treeRulesDirPath,
              curatedSpelling: join(".curated", relativeFilePath),
              localSpellings: spellings,
            }),
          );
        }

        return false;
      });

    const selectedFiles = [
      ...localFiles.map((file) => ({
        file,
        sourceRelativeFilePath: relative(rulesyncOutputRoot, file),
        relativeFilePath: relative(rulesyncOutputRoot, file),
      })),
      ...curatedFiles.map(({ file, relativeFilePath }) => ({
        file,
        sourceRelativeFilePath: join(".curated", relativeFilePath),
        relativeFilePath,
      })),
    ];

    this.logger.debug(`Found ${selectedFiles.length} rulesync files under ${rulesyncOutputRoot}`);

    const includedNames = resolveIncludedRuleNames(this.featureOptions);
    const rules = await Promise.all(
      selectedFiles.map(async ({ sourceRelativeFilePath, relativeFilePath }) => {
        checkPathTraversal({
          relativePath: sourceRelativeFilePath,
          intendedRootDir: rulesyncOutputRoot,
        });

        const isCurated = sourceRelativeFilePath !== relativeFilePath;
        const sourcePath = join(treeRulesDirPath, sourceRelativeFilePath);
        const load = async (): Promise<RulesyncRule> =>
          RulesyncRule.fromFile({
            outputRoot: treeParent,
            relativeDirPath: treeRulesDirPath,
            relativeFilePath: sourceRelativeFilePath,
            deriveSubprojectPathFromGlobs: this.deriveSubprojectPathFromGlobs,
            ...(isCurated && {
              filterFrontmatter: (frontmatter) =>
                this.keepCanonicalFrontmatter({ frontmatter, rulePath: sourcePath }),
            }),
          });

        if (!isCurated) {
          return await load();
        }
        const name = normalizeRuleFilterName(toPosixPath(relativeFilePath));
        const reservedOutput = this.getClineNonRuleOutputDir(relativeFilePath);
        const rule = await this.loadFetchedSource({
          kind: "rule",
          sourceTree,
          relativeDirPath: join(treeName, CURATED_RULES_FEATURE_SUBDIR),
          relativeFilePath,
          load,
          isSelected: includedNames?.includes(name) ?? true,
          outputRetentionNote:
            reservedOutput === undefined
              ? undefined
              : "With --delete, the Cline rules sweep is skipped while this rule is left out. If AGENTS.md is written, its generated content leaves this rule out.",
        });
        if (rule === undefined) {
          this.leftOutRuleNames.add(name);
          return undefined;
        }

        const curatedRule = new RulesyncRule({
          outputRoot: treeParent,
          relativeDirPath: treeRulesDirPath,
          relativeFilePath,
          frontmatter: rule.getFrontmatter(),
          body: rule.getBody(),
        });
        this.curatedRulePaths.set(curatedRule, sourcePath);
        return curatedRule;
      }),
    );

    return rules.filter((rule) => rule !== undefined);
  }

  /**
   * The frontmatter of a rule fetched from a declared source, keeping only the
   * canonical, tool-neutral fields and dropping every tool section, since keys
   * of those are copied into the generated files. A local rule of the same name
   * keeps its tool-specific settings.
   */
  private keepCanonicalFrontmatter({
    frontmatter,
    rulePath,
  }: {
    frontmatter: Record<string, unknown>;
    rulePath: string;
  }): Record<string, unknown> {
    const kept = keepCuratedFrontmatterKeys({
      frontmatter,
      allowedKeys: CURATED_RULE_FRONTMATTER_KEYS,
    });
    if (kept.droppedKeys.length > 0) {
      const scopeKeys = listDroppedRuleScopeKeys({ frontmatter, droppedKeys: kept.droppedKeys });
      const scopeWarning =
        scopeKeys.length > 0
          ? ` This removes what limited the rule or switched it off (${scopeKeys.map(stripControlCharacters).join(", ")}), so it may now apply everywhere; only \`globs\` can limit a fetched rule.`
          : "";
      warnOnceWithFallback(
        this.logger,
        `Dropped frontmatter from source-installed rule ${quoteForLog(rulePath)}: ${kept.droppedKeys.map(stripControlCharacters).join(", ")}.${scopeWarning} A rule installed from a source keeps only these frontmatter fields: ${CURATED_RULE_FRONTMATTER_KEYS.join(", ")}. Copy it into .rulesync/rules/ locally to keep tool-specific settings.`,
      );
    }
    return kept.frontmatter;
  }

  /**
   * Load and merge rulesync rule files from every configured input root's
   * `.rulesync/rules/` directory, by relative path, so that a rule with the
   * same target path from a later root replaces the earlier root's copy
   * (case-insensitive, matching the intra-root collision handling).
   *
   * This is the side-effect-free half of `loadRulesyncFiles`: it does not
   * warn about a missing root rule or validate `localRoot` placement, so it
   * is also safe to call from code paths — like
   * `warnForFoldImportDuplicationRisk` — that only need the merged rule set
   * and must not trigger `loadRulesyncFiles`'s generate-time checks.
   */
  private async loadMergedRulesyncRules(): Promise<RulesyncRule[]> {
    const perRoot = await Promise.all(
      this.inputRoots.map((root) => this.loadRulesyncFilesForRoot(root)),
    );

    const identity = (rule: RulesyncRule): string => rule.getRelativeFilePath();
    return mergeByCaseInsensitiveIdentity({
      perRoot: this.withoutOverriddenByLeftOut({ perRoot, identity }),
      identity,
      artifactName: "rule",
      logger: this.logger,
    });
  }

  /**
   * Implementation of abstract method from FeatureProcessor
   * Load and parse rulesync rule files from every configured input root's
   * `.rulesync/rules/` directory, merging by relative path so that a rule
   * with the same target path from a later root replaces the earlier root's
   * copy (case-insensitive, matching the intra-root collision handling).
   */
  async loadRulesyncFiles({
    recordSkippedOutputs,
  }: { recordSkippedOutputs?: boolean } = {}): Promise<RulesyncFile[]> {
    const skippedOutputs = new Set<string>();
    this.unreadableSourceFilePaths = skippedOutputs;
    const factory = this.getFactory(this.toolTarget);

    const mergedRules = await this.loadMergedRulesyncRules();
    const rulesyncRules = this.selectIncludedRules({ rules: mergedRules, factory });
    // Measured against the rules targeting this tool, so a rule whose `targets`
    // frontmatter excludes it does not make the selection look narrowed.
    const isTargeted = (rule: RulesyncRule): boolean =>
      factory.class.isTargetedByRulesyncRule(rule);
    this.includeNarrowedSelection =
      rulesyncRules.filter(isTargeted).length < mergedRules.filter(isTargeted).length;

    const usableRules = this.dropUnsafeSubprojectPaths({
      rules: rulesyncRules,
      factory,
      skippedOutputs: recordSkippedOutputs ? skippedOutputs : undefined,
    });

    // The root rule (and a `localRoot` rule, which belongs beside it) reaches
    // this tool through another target's file, so only non-root rules are
    // converted and a missing root rule is not reported. That other file is a
    // project file, so in global mode the root rule is converted as usual.
    if (factory.meta.skipsRootRule && !this.global) {
      return usableRules.filter(
        (rule) =>
          !rule.getFrontmatter().root && !rule.getFrontmatter().localRoot && isTargeted(rule),
      );
    }

    const rootRules = usableRules.filter((rule) => rule.getFrontmatter().root);

    // Filter roots to those targeting this tool
    const targetedRootRules = rootRules.filter((rule) =>
      factory.class.isTargetedByRulesyncRule(rule),
    );

    // Leaving the root rule out through `include` is a deliberate choice, not
    // a missing file, so it is not reported.
    const rootRuleLeftOutByInclude = mergedRules.some(
      (rule) =>
        rule.getFrontmatter().root &&
        factory.class.isTargetedByRulesyncRule(rule) &&
        !usableRules.includes(rule),
    );
    if (targetedRootRules.length === 0 && usableRules.length > 0 && !rootRuleLeftOutByInclude) {
      this.logger.warn(
        `No root rulesync rule file found for target '${this.toolTarget}'. Consider adding 'root: true' to one of your rule files in ${RULESYNC_RULES_RELATIVE_DIR_PATH}.`,
      );
    }

    // Validation for localRoot — scoped to this tool's target
    const localRootRules = usableRules.filter((rule) => rule.getFrontmatter().localRoot);
    const targetedLocalRootRules = localRootRules.filter((rule) =>
      factory.class.isTargetedByRulesyncRule(rule),
    );

    if (targetedLocalRootRules.length > 1) {
      throw new Error(
        `Multiple localRoot rules found for target '${this.toolTarget}': ${formatRulePaths(targetedLocalRootRules)}. Only one rule can have localRoot: true`,
      );
    }

    if (targetedLocalRootRules.length > 0 && targetedRootRules.length === 0) {
      throw new Error(
        `localRoot: true requires a root: true rule to exist for target '${this.toolTarget}' (found in ${formatRulePaths(targetedLocalRootRules)})`,
      );
    }

    // In global mode, retain non-root rules when the target can emit or fold them globally
    if (this.global) {
      const globalPaths = factory.class.getSettablePaths({ global: true });
      const supportsGlobalNonRoot =
        ("nonRoot" in globalPaths && globalPaths.nonRoot !== null) ||
        (factory.meta.supportsGlobal && factory.meta.collisionPolicy === "fold");

      const nonRootRules = usableRules.filter(
        (rule) =>
          !rule.getFrontmatter().root &&
          !rule.getFrontmatter().localRoot &&
          factory.class.isTargetedByRulesyncRule(rule),
      );

      const globalRoutedRules = supportsGlobalNonRoot
        ? []
        : nonRootRules.filter((rule) => factory.class.isEmittedAsGlobalNonRootRule?.(rule));
      const ignoredNonRootRules = supportsGlobalNonRoot
        ? []
        : nonRootRules.filter((rule) => !globalRoutedRules.includes(rule));
      if (ignoredNonRootRules.length > 0) {
        this.logger.warn(
          `${ignoredNonRootRules.length} non-root rulesync rules found, but it's in global mode, so ignoring them: ${formatRulePaths(ignoredNonRootRules)}`,
        );
      }
      if (targetedLocalRootRules.length > 0) {
        this.logger.warn(
          `${targetedLocalRootRules.length} localRoot rules found, but localRoot is not supported in global mode, ignoring them: ${formatRulePaths(targetedLocalRootRules)}`,
        );
      }
      return supportsGlobalNonRoot
        ? [...targetedRootRules, ...nonRootRules]
        : [...targetedRootRules, ...globalRoutedRules];
    }

    // In project mode, exclude root rules not targeting this tool and filter non-root by target
    const nonRootRules = usableRules.filter(
      (rule) => !rule.getFrontmatter().root && factory.class.isTargetedByRulesyncRule(rule),
    );
    return [...targetedRootRules, ...nonRootRules];
  }

  /**
   * Whether the target's `include` rules option left out at least one rule
   * that targets this tool in the last `loadRulesyncFiles` call. `["*"]`, or a
   * list naming every rule the tool would receive, narrows nothing.
   */
  didIncludeNarrowSelection(): boolean {
    return this.includeNarrowedSelection;
  }

  /**
   * The `localRoot` body the last `convertRulesyncFilesToToolFiles` call
   * appended to the root file (`append-to-root`), or `undefined` when it
   * appended none (no `localRoot` rule, or one written to its own local file).
   */
  getAppendedLocalRootBody(): string | undefined {
    return this.appendedLocalRootBody;
  }

  /**
   * Narrow the rules to the ones the target's `include` rules option names.
   * The option is a pure narrowing filter: a named rule still has to target
   * this tool through its `targets` frontmatter, which is checked afterwards
   * as for any other rule. A name that matches no rule (local or curated) is
   * an error, so a renamed or removed rule does not silently disappear from
   * the target. `["*"]` selects every rule, as in `sources[].rules`.
   */
  private selectIncludedRules({
    rules,
    factory,
    warn = true,
  }: {
    rules: RulesyncRule[];
    factory: ToolRuleFactory;
    /** Whether to warn about named rules the `targets` frontmatter excludes. */
    warn?: boolean;
  }): RulesyncRule[] {
    const names = resolveIncludedRuleNames(this.featureOptions);
    if (names === undefined) {
      return rules;
    }

    const availableNames = new Set(rules.map(getRuleSelectionName));
    const unknownNames = names.filter(
      (name) => !availableNames.has(name) && !this.leftOutRuleNames.has(name),
    );
    if (unknownNames.length > 0) {
      throw new Error(
        `Unknown rule name${unknownNames.length > 1 ? "s" : ""} in the \`include\` rules option of target '${this.toolTarget}': ${unknownNames.map(quoteForLog).join(", ")}. ` +
          `Each name must match a rule file under ${RULESYNC_RULES_RELATIVE_DIR_PATH} (including fetched rules in .curated/), without the .md extension, e.g. "git-safety" for git-safety.md.`,
      );
    }

    const selectedNames = new Set(names);
    const selectedRules = rules.filter((rule) => selectedNames.has(getRuleSelectionName(rule)));
    const excludedByFrontmatter = selectedRules.filter(
      (rule) => !factory.class.isTargetedByRulesyncRule(rule),
    );
    if (warn && excludedByFrontmatter.length > 0) {
      this.logger.warn(
        `The \`include\` rules option of target '${this.toolTarget}' names rules whose \`targets\` frontmatter excludes it, so they are not generated: ${formatRulePaths(excludedByFrontmatter)}`,
      );
    }
    return selectedRules;
  }

  /**
   * Align the rules with each other through the tool's `alignRulesyncRules`
   * hook, printing its warnings unless `warn` is off.
   */
  private alignRulesyncRules(
    rules: RulesyncRule[],
    { warn = true }: { warn?: boolean } = {},
  ): RulesyncRule[] {
    const aligned = this.getFactory(this.toolTarget).class.alignRulesyncRules?.(rules);
    if (!aligned) return rules;
    if (warn) {
      for (const warning of aligned.warnings) {
        this.logger.warn(warning);
      }
    }
    return aligned.rules;
  }

  /**
   * Warn when importing a `collisionPolicy: "fold"` target's root file while
   * `.rulesync/rules/` still holds non-root rules targeting it. A fold target
   * (codexcli, junie, and others) concatenates every targeted non-root rule
   * into its one root output file on `generate`. Importing that root file
   * back therefore re-reads the already-folded content as a single new
   * rulesync rule, while the original non-root rules stay in place
   * untouched — the next `generate` folds both together, duplicating the
   * content once per generate/import cycle with nothing to indicate why.
   *
   * This does not attempt to detect or drop the specific duplicated content
   * (the root file has no marker recording which rule contributed what); it
   * only surfaces that the cycle produces one, per the "at minimum, warn"
   * option recorded on issue #2743.
   *
   * Only the actual `rulesync import` call site invokes this (and only once
   * it has confirmed there is something to import) — `loadToolFiles` is also
   * the entry point for `rulesync convert` and `rulesync fetch`, neither of
   * which writes to `.rulesync/rules/` or carries this duplication risk.
   *
   * Reads via `loadMergedRulesyncRules` rather than `loadRulesyncFiles`
   * deliberately: this runs before the imported root file is written, so
   * `.rulesync/rules/` never yet has a root rule targeting this tool, and
   * `loadRulesyncFiles`'s "no root rule found" warning and `localRoot`
   * validation (which can throw) would fire spuriously on every fold-tool
   * import — including ones where nothing is actually misconfigured.
   *
   * In global mode, a `localRoot: true` rule is excluded from the
   * duplication check the same way `loadRulesyncFiles`'s global-mode branch
   * excludes it from `nonRootRules`: `generate` ignores `localRoot` entirely
   * in global mode, so such a rule is never actually folded into the global
   * root output and warning about it here would be inaccurate. The same goes
   * for a tool that writes `localRoot` to a dedicated local file.
   *
   * Non-root rules written to a file other than the root (nested
   * per-directory files, Pi's `APPEND_SYSTEM.md`) get a separate warning when
   * that file already exists and would import under a different name.
   */
  async warnForFoldImportDuplicationRisk(): Promise<void> {
    const factory = this.getFactory(this.toolTarget);
    if (factory.meta.collisionPolicy !== "fold") {
      return;
    }

    // Resolve placement the way generate does: Pi's non-root rules follow the
    // root rule's `pi.contextFile` (aligned silently here, since the mismatch
    // warning belongs to generate).
    const loadedRules = await this.loadMergedRulesyncRules();
    // Only the rules `include` selects reach the root output. An invalid or
    // unknown name is reported by generate; a warning must not abort the
    // import, so fall back to every rule here.
    let includedRules = loadedRules;
    try {
      includedRules = this.selectIncludedRules({ rules: loadedRules, factory, warn: false });
    } catch {
      // Keep every rule.
    }
    const mergedRules = this.alignRulesyncRules(
      this.dropUnsafeSubprojectPaths({ rules: includedRules, factory }),
      { warn: false },
    );
    const targetedRules = mergedRules.filter((rule) =>
      factory.class.isTargetedByRulesyncRule(rule),
    );
    // An invalid `includeLocalRoot` is reported by generate; a warning must
    // not abort the import, so fall back to the default here.
    let includeLocalRoot = !this.global;
    try {
      includeLocalRoot &&= resolveBooleanRulesOption({
        options: this.featureOptions,
        key: "includeLocalRoot",
      });
    } catch {
      // Keep the default.
    }
    const targetedNonRootRules = targetedRules.filter(
      (rule) =>
        !rule.getFrontmatter().root &&
        // A `localRoot` rule is ignored in global mode or when local roots are
        // excluded, and a tool with a dedicated local file (e.g.
        // `CRUSH.local.md`) writes it there instead of folding it.
        !(
          rule.getFrontmatter().localRoot &&
          (!includeLocalRoot || factory.meta.localRootMode === "separate-local-file")
        ),
    );

    // Every path the root output can take: the default root file plus
    // wherever a root rule sends it (Pi's `AGENTS.override.md`, which the
    // non-root rules follow on generate).
    const rootPaths = new Set<string>();
    const { root } = factory.class.getSettablePaths({ global: this.global });
    if (root) {
      rootPaths.add(posix.join(normalizeRelativeDir(root.relativeDirPath), root.relativeFilePath));
    }
    for (const rulesyncRule of targetedRules.filter((rule) => rule.getFrontmatter().root)) {
      const toolRule = this.toUnvalidatedToolRule({ factory, rulesyncRule });
      rootPaths.add(toolOutputPath(toolRule));
    }

    // Only rules that land in the root file are folded. Any other non-root
    // rule is written to a file of its own (a nested per-directory
    // `AGENTS.md` for codexcli, pool, vibe, dsh, warp and reasonix, or Pi's
    // `APPEND_SYSTEM.md`) that import reads back as a separate rulesync rule
    // named after that file; it duplicates the source rule only when the
    // source has another name.
    const separateRules: RuleConversion[] = [];
    const foldedRules: RulesyncRule[] = [];
    let localRootCounted = false;
    for (const rulesyncRule of targetedNonRootRules) {
      // A remaining `localRoot` rule is appended to the root file whatever its
      // own path would be. Generate rejects several `localRoot` rules, so only
      // the first is listed.
      if (rulesyncRule.getFrontmatter().localRoot) {
        if (!localRootCounted) {
          foldedRules.push(rulesyncRule);
          localRootCounted = true;
        }
        continue;
      }
      const toolRule = this.toUnvalidatedToolRule({ factory, rulesyncRule });
      if (rootPaths.size === 0 || rootPaths.has(toolOutputPath(toolRule))) {
        foldedRules.push(rulesyncRule);
      } else {
        separateRules.push({ toolRule, rulesyncRule });
      }
    }

    // A global import checks `~/.rulesync/`, not the current directory.
    const inHome = this.global ? " in your home directory" : "";
    if (foldedRules.length > 0) {
      this.logger.warn(
        `Importing ${this.toolTarget}'s root file will re-add content already folded from ${formatRulePaths(foldedRules)}${inHome}: ${this.toolTarget} concatenates every non-root rule into its single root output file, so the imported copy duplicates them the next time you run \`rulesync generate --targets ${this.toolTarget}\`. Review the imported rule and remove the duplicated content, or remove the original non-root rule files, before generating again.`,
      );
    }

    const duplicated: RuleConversion[] = [];
    for (const conversion of separateRules) {
      const { toolRule, rulesyncRule } = conversion;
      const importedName = toolRule.toRulesyncRule().getRelativeFilePath();
      if (importedName.toLowerCase() === rulesyncRule.getRelativeFilePath().toLowerCase()) {
        continue;
      }
      if (await fileExists(toolRule.getFilePath())) {
        duplicated.push(conversion);
      }
    }
    if (duplicated.length > 0) {
      const fileNames = [
        ...new Set(duplicated.map(({ toolRule }) => toolRule.getRelativeFilePath())),
      ].join(", ");
      this.logger.warn(
        `Importing ${this.toolTarget}'s ${fileNames} files outside the root file will re-add content already written from ${formatRulePaths(duplicated.map(({ rulesyncRule }) => rulesyncRule))}${inHome}: each such file is imported as its own rule under a name derived from its path, so the imported copy and the original rule resolve to the same file and are concatenated the next time you run \`rulesync generate --targets ${this.toolTarget}\`. Remove one of the two copies before generating again.`,
      );
    }
  }

  /**
   * Drop the imported tool rules whose import would duplicate existing
   * rulesync rules (see `getImportSkipReasonForSourceRules`), with a warning
   * for each. Reads the merged input roots and applies the rules `include`
   * option the way generate does.
   */
  async dropImportsDuplicatingSourceRules(toolFiles: ToolFile[]): Promise<ToolFile[]> {
    const factory = this.getFactory(this.toolTarget);
    if (!factory.class.getImportSkipReasonForSourceRules) {
      return toolFiles;
    }
    // Only the rules `include` selects reach the output, as in generate. An
    // invalid selection is reported by generate; here every rule is kept,
    // which can only skip more.
    const loadedRules = await this.loadMergedRulesyncRules();
    let sourceRules = loadedRules;
    try {
      sourceRules = this.selectIncludedRules({ rules: loadedRules, factory, warn: false });
    } catch {
      // Keep every rule.
    }
    sourceRules = this.dropUnsafeSubprojectPaths({ rules: sourceRules, factory });
    return toolFiles.filter((toolFile) => {
      if (!(toolFile instanceof ToolRule)) {
        return true;
      }
      const reason = factory.class.getImportSkipReasonForSourceRules?.({
        toolRule: toolFile,
        sourceRules,
      });
      if (reason === undefined) {
        return true;
      }
      this.logger.warn(
        `Skipping ${stripControlCharacters(toPosixPath(join(toolFile.getRelativeDirPath(), toolFile.getRelativeFilePath())))} on import: ${reason}${this.global ? " These rules are in your home directory." : ""}`,
      );
      return false;
    });
  }

  /**
   * Keep an `agentsmd.subprojectPath` with a `..` segment that a source wrote
   * out of the conversion, where it could stop every other rule from generating.
   * A tool that places or scopes the rule by the path does not get the rule,
   * since writing it without the path would widen where it applies. Any other
   * tool gets it without the path. A local rule is left as it is and still
   * fails, since its author can fix it.
   */
  private dropUnsafeSubprojectPaths({
    rules,
    factory,
    skippedOutputs,
  }: {
    rules: RulesyncRule[];
    factory: ToolRuleFactory;
    skippedOutputs?: Set<string>;
  }): RulesyncRule[] {
    return rules.flatMap((rule) => {
      const curatedPath = this.curatedRulePaths.get(rule);
      const subprojectPath = rule.getFrontmatter().agentsmd?.subprojectPath;
      if (
        curatedPath === undefined ||
        !subprojectPath?.split(/[/\\]/).includes("..") ||
        !factory.class.isTargetedByRulesyncRule(rule)
      ) {
        return [rule];
      }

      const withSubprojectPath = (value: string): RulesyncRule =>
        new RulesyncRule({
          outputRoot: rule.getOutputRoot(),
          relativeDirPath: rule.getRelativeDirPath(),
          relativeFilePath: rule.getRelativeFilePath(),
          frontmatter: {
            ...rule.getFrontmatter(),
            agentsmd: { ...rule.getFrontmatter().agentsmd, subprojectPath: value },
          },
          body: rule.getBody(),
        });
      const convert = (rulesyncRule: RulesyncRule): ToolRule =>
        this.toUnvalidatedToolRule({ factory, rulesyncRule });
      const withoutPath = withSubprojectPath("");

      // No tool uses the path here, and some adapters refuse a global non-root rule.
      const { root, localRoot } = rule.getFrontmatter();
      if (this.global || root || localRoot) {
        return [withoutPath];
      }

      // Otherwise it is up to the adapter, so compare what it makes of the rule
      // with and without a path.
      const plain = convert(withoutPath);
      const nested = convert(withSubprojectPath("subproject"));
      if (
        plain.getRelativePathFromCwd() === nested.getRelativePathFromCwd() &&
        plain.getFileContent() === nested.getFileContent()
      ) {
        return [withoutPath];
      }

      if (skippedOutputs) {
        const { root: rootOutput } = factory.class.getSettablePaths({ global: this.global });
        const outputPath = resolve(plain.getFilePath());
        // A root file may also contain rules that the sweep should retract.
        if (
          !rootOutput ||
          caseFoldIdentity(outputPath) !==
            caseFoldIdentity(
              resolve(this.outputRoot, rootOutput.relativeDirPath, rootOutput.relativeFilePath),
            )
        ) {
          skippedOutputs.add(outputPath);
        }
      }

      warnOnceWithFallback(
        this.logger,
        `Skipping source-installed rule ${quoteForLog(toPosixPath(curatedPath))} for the tools that use its agentsmd.subprojectPath: ${quoteValueForWarning(subprojectPath)} must not contain "..".`,
      );
      return [];
    });
  }

  private toUnvalidatedToolRule({
    factory,
    rulesyncRule,
  }: {
    factory: ToolRuleFactory;
    rulesyncRule: RulesyncRule;
  }): ToolRule {
    return factory.class.fromRulesyncRule({
      outputRoot: this.outputRoot,
      rulesyncRule,
      validate: false,
      global: this.global,
    });
  }

  /**
   * Implementation of abstract method from FeatureProcessor
   * Load tool-specific rule configurations and parse them into ToolRule instances
   */
  async loadToolFiles({
    forDeletion = false,
  }: {
    forDeletion?: boolean;
  } = {}): Promise<ToolFile[]> {
    const toolFiles = await this.loadToolFilesUnmarked({ forDeletion });
    if (forDeletion && this.preserveUnmanagedContent) {
      // Only root rule files are fenced, as on the generate side; per-rule
      // files stay wholly rulesync's and are deleted as before. The personal
      // local-root file is matched by name, since a deletion listing does not
      // always flag it as a root.
      const { localRootFileName } = this.getFactory(this.toolTarget).meta;
      for (const file of toolFiles) {
        if (
          file instanceof ToolRule &&
          (file.isRoot() ||
            file.isLocalRoot() ||
            (localRootFileName !== undefined && file.getRelativeFilePath() === localRootFileName))
        ) {
          file.enableUnmanagedContentPreservation();
        }
      }
    }
    return toolFiles;
  }

  private async loadToolFilesUnmarked({
    forDeletion,
  }: {
    forDeletion: boolean;
  }): Promise<ToolFile[]> {
    try {
      const factory = this.getFactory(this.toolTarget);
      const settablePaths = factory.class.getSettablePaths({
        global: this.global,
      });

      /**
       * The tool's own root file, as opposed to whichever root
       * `rootToolRules` ends up resolving. A legacy root reached through
       * `alternativeRoots` is deliberately not counted here: it is a
       * hand-authored file Rulesync never writes, so it has folded nothing in,
       * and in Junie's resolution order it ranks *below* the multi-file layout
       * that `importOnlyRoots` describes. Gating those roots on it would drop
       * exactly the files the tool is really reading.
       *
       * Resolved once, up front, so the two blocks that need it do not depend
       * on each other's evaluation order.
       */
      const omitsRootFiles = this.omitsRootFiles();
      const primaryRootFilePaths = settablePaths.root
        ? await findFilesByGlobs(
            rootRelativeGlob(
              settablePaths.root.relativeDirPath ?? ".",
              settablePaths.root.relativeFilePath,
            ),
            { cwd: this.outputRoot },
          )
        : [];

      const context: ToolFileLoadContext = {
        factory,
        settablePaths,
        forDeletion,
        omitsRootFiles,
        primaryRootFilePaths,
      };

      const rootToolRules = await this.loadRootToolRules(context);
      this.logger.debug(`Found ${rootToolRules.length} root tool rule files`);
      const localRootToolRules = await this.loadLocalRootToolRules(context);
      this.logger.debug(`Found ${localRootToolRules.length} local root tool rule files`);
      const rootMirrorDeletionRules = await this.loadRootMirrorDeletionRules(context);
      const extraFixedToolRules = await this.loadExtraFixedToolRules(context);
      this.logger.debug(`Found ${extraFixedToolRules.length} extra fixed tool rule files`);
      const nestedToolRules = await this.loadNestedToolRules(context);
      this.logger.debug(`Found ${nestedToolRules.length} nested tool rule files`);
      const importOnlyToolRules = await this.loadImportOnlyToolRules(context);
      this.logger.debug(`Found ${importOnlyToolRules.length} import-only tool rule files`);
      const nonRootToolRules = await this.loadNonRootToolRules(context);
      this.logger.debug(`Found ${nonRootToolRules.length} non-root tool rule files`);

      return [
        // Ahead of the root rules on purpose: an import that maps two tool files
        // onto one `.rulesync/rules/` name keeps the last of them, so a root
        // file outranks a read-only root that happens to hold, say, an
        // `overview.md`. `onlyWhenRootAbsent` already keeps the two apart
        // whenever the tool's own root file exists; this is what settles the
        // remaining case, a legacy root beside a read-only one. Either way the
        // loser is named in a collision warning rather than dropped silently.
        // (A statement about these two blocks only: `nonRoot` rules come last
        // and have always outranked the root file.)
        ...importOnlyToolRules,
        ...rootToolRules,
        ...localRootToolRules,
        ...rootMirrorDeletionRules,
        ...extraFixedToolRules,
        ...nestedToolRules,
        ...nonRootToolRules,
      ];
    } catch (error) {
      reportToolLoadError({
        logger: this.logger,
        message: `Failed to load tool files for ${this.toolTarget}`,
        reason: formatError(error),
      });
      return [];
    }
  }

  /** A discovered file's directory relative to the output root (`.` at the root). */
  private resolveRelativeDirPath(filePath: string): string {
    const dirName = dirname(relative(this.outputRoot, filePath));
    return dirName === "" ? "." : dirName;
  }

  /**
   * Deletion rules for root-shaped paths: the directory is resolved from the
   * file itself and checked against the output root, and only deletable rules
   * are kept.
   */
  private buildRootDeletionRules({
    factory,
    filePaths,
  }: {
    factory: ToolRuleFactory;
    filePaths: string[];
  }): ToolRule[] {
    return filePaths
      .map((filePath) => {
        const relativeDirPath = this.resolveRelativeDirPath(filePath);
        checkPathTraversal({
          relativePath: relativeDirPath,
          intendedRootDir: this.outputRoot,
        });
        return factory.class.forDeletion({
          outputRoot: this.outputRoot,
          relativeDirPath,
          relativeFilePath: basename(filePath),
          global: this.global,
        });
      })
      .filter((rule) => rule.isDeletable());
  }

  /**
   * Deletion rules for paths under the non-root directory: the file path is
   * taken relative to that directory and checked against it, and only
   * deletable rules are kept.
   */
  private buildNonRootDeletionRules({
    factory,
    filePaths,
    nonRootOutputRoot,
    relativeDirPath,
  }: {
    factory: ToolRuleFactory;
    filePaths: string[];
    nonRootOutputRoot: string;
    relativeDirPath: string;
  }): ToolRule[] {
    return filePaths
      .map((filePath) => {
        const relativeFilePath = relative(nonRootOutputRoot, filePath);
        checkPathTraversal({
          relativePath: relativeFilePath,
          intendedRootDir: nonRootOutputRoot,
        });
        return factory.class.forDeletion({
          outputRoot: this.outputRoot,
          relativeDirPath,
          relativeFilePath,
          global: this.global,
        });
      })
      .filter((rule) => rule.isDeletable());
  }

  /**
   * Import counterpart of {@link buildRootDeletionRules} for the root-shaped
   * scans (root, legacy roots, read-only roots, extra fixed files and nested
   * files), whose paths all sit at a directory Rulesync resolves from the file
   * itself.
   */
  private buildImportRules({
    factory,
    filePaths,
  }: {
    factory: ToolRuleFactory;
    filePaths: string[];
  }): Promise<ToolRule[]> {
    return Promise.all(
      filePaths.map((filePath) => {
        const relativeDirPath = this.resolveRelativeDirPath(filePath);
        checkPathTraversal({
          relativePath: relativeDirPath,
          intendedRootDir: this.outputRoot,
        });
        return factory.class.fromFile({
          outputRoot: this.outputRoot,
          relativeDirPath,
          relativeFilePath: basename(filePath),
          global: this.global,
        });
      }),
    );
  }

  /**
   * Paths relative to the output root, stripped of control characters (they
   * come off the filesystem) and capped at
   * {@link MAX_LISTED_SKIPPED_IMPORT_ONLY_PATHS} with an `and N more` suffix.
   */
  private formatCappedPathList(filePaths: string[]): string {
    const names = filePaths.map((filePath) =>
      stripControlCharacters(relative(this.outputRoot, filePath)),
    );
    const listedNames = names.slice(0, MAX_LISTED_SKIPPED_IMPORT_ONLY_PATHS);
    const remainingCount = names.length - listedNames.length;
    return `${listedNames.join(", ")}${remainingCount > 0 ? ` and ${remainingCount} more` : ""}`;
  }

  /** The root rules (with legacy `alternativeRoots` as fallback), for import or deletion. */
  private async loadRootToolRules({
    factory,
    settablePaths,
    forDeletion,
    omitsRootFiles,
    primaryRootFilePaths,
  }: ToolFileLoadContext): Promise<ToolRule[]> {
    if (!settablePaths.root) {
      return [];
    }

    if (forDeletion && omitsRootFiles) {
      // Only sweep the file Rulesync writes: a `.claude/CLAUDE.md` is
      // hand-authored, so it is reported instead of deleted.
      await this.warnForShadowingRootFiles({ includePrimaryRoots: false });
      return this.buildRootDeletionRules({ factory, filePaths: primaryRootFilePaths });
    }

    const uniqueRootFilePaths = await findFilesWithFallback(
      primaryRootFilePaths,
      settablePaths.alternativeRoots,
      (alt) => rootRelativeGlob(alt.relativeDirPath, alt.relativeFilePath),
      this.outputRoot,
    );

    if (forDeletion) {
      return this.buildRootDeletionRules({ factory, filePaths: uniqueRootFilePaths });
    }

    return await this.buildImportRules({ factory, filePaths: uniqueRootFilePaths });
  }

  /**
   * Load the separate `*.local.md` file (import and deletion) when the
   * tool uses one, so a personal local-root file round-trips back to a
   * canonical `localRoot: true` rulesync rule instead of being emit-only.
   */
  private async loadLocalRootToolRules({
    factory,
    settablePaths,
    forDeletion,
    omitsRootFiles,
  }: ToolFileLoadContext): Promise<ToolRule[]> {
    if (
      this.global ||
      factory.meta.localRootMode !== "separate-local-file" ||
      !factory.meta.localRootFileName
    ) {
      return [];
    }
    const fileName = factory.meta.localRootFileName;

    const filePaths = await (async () => {
      if (factory.class.getLocalRootFileGlob) {
        return await findFilesByGlobs(factory.class.getLocalRootFileGlob({ fileName }), {
          cwd: this.outputRoot,
        });
      }
      if (!settablePaths.root) {
        return [];
      }
      const primaryLocalFilePaths = await findFilesByGlobs(
        rootRelativeGlob(settablePaths.root.relativeDirPath ?? ".", fileName),
        { cwd: this.outputRoot },
      );
      if (forDeletion && omitsRootFiles) {
        return primaryLocalFilePaths;
      }
      return await findFilesWithFallback(
        primaryLocalFilePaths,
        settablePaths.alternativeRoots,
        (alt) => rootRelativeGlob(alt.relativeDirPath, fileName),
        this.outputRoot,
      );
    })();

    if (forDeletion) {
      return this.buildRootDeletionRules({ factory, filePaths: filePaths });
    }

    const importedRules = await Promise.all(
      filePaths.map(async (filePath) => {
        const relativeDirPath = this.resolveRelativeDirPath(filePath);
        checkPathTraversal({
          relativePath: relativeDirPath,
          intendedRootDir: this.outputRoot,
        });
        const body = await readFileContent(filePath);
        return this.buildLocalRootFile({
          factory,
          fileName: basename(filePath),
          body,
          relativeDirPath,
          localRoot: true,
        });
      }),
    );
    return importedRules.filter((rule): rule is ToolRule => rule !== null);
  }

  /** The root mirror files to delete, only while the primary root file exists. */
  private async loadRootMirrorDeletionRules({
    factory,
    forDeletion,
  }: ToolFileLoadContext): Promise<ToolRule[]> {
    const rootMirror = factory.class.getRootMirror?.();
    if (!forDeletion || this.global || !rootMirror) {
      return [];
    }
    const { primaryGlob, mirrorGlob } = rootMirror.getMirrorDeletionGlobs();
    const primaryPaths = await findFilesByGlobs(primaryGlob, { cwd: this.outputRoot });
    if (primaryPaths.length === 0) {
      return [];
    }
    const mirrorPaths = await findFilesByGlobs(mirrorGlob, { cwd: this.outputRoot });
    return this.buildRootDeletionRules({ factory, filePaths: mirrorPaths });
  }

  /**
   * Extra fixed-path files (e.g. Pi's APPEND_SYSTEM.md) enumerated for both
   * import and deletion so they round-trip and stale files are cleaned up —
   * except `importOnly` entries, which are enumerated on import only.
   */
  private async loadExtraFixedToolRules({
    factory,
    forDeletion,
  }: ToolFileLoadContext): Promise<ToolRule[]> {
    const extraFiles = factory.class
      .getExtraFixedFiles?.({ global: this.global })
      .filter((file) => !(forDeletion && file.importOnly));
    if (!extraFiles || extraFiles.length === 0) {
      return [];
    }

    // Files only: a glob entry such as `*.md` would otherwise match a
    // directory named `x.md`, which cannot be read as a rule.
    const findExtraFiles = async (files: ToolRuleExtraFixedFile[]) =>
      files.length === 0
        ? []
        : await findFilesByGlobs(
            files.map((file) => rootRelativeGlob(file.relativeDirPath, file.relativeFilePath)),
            { cwd: this.outputRoot, type: "file" },
          );
    const managedFilePaths = await findExtraFiles(extraFiles.filter((file) => !file.importOnly));
    if (forDeletion) {
      return managedFilePaths.length === 0
        ? []
        : this.buildRootDeletionRules({ factory, filePaths: managedFilePaths });
    }

    // An `importOnly` directory is shared with hand-written files, so a
    // symlink there (the file or a directory above it) may point anywhere;
    // skip it rather than copy its target into `.rulesync/rules/`, where
    // it may be committed. A link is detected as a file whose real path,
    // taken against the real output root, differs from its spelled one.
    const importOnlyFilePaths: string[] = [];
    for (const filePath of await findExtraFiles(extraFiles.filter((file) => file.importOnly))) {
      const spelledPath = toPosixPath(relative(this.outputRoot, filePath));
      const realPath = await resolvedRelativePath({
        rootPath: this.outputRoot,
        targetPath: filePath,
      });
      if (realPath !== spelledPath) {
        this.logger.warn(
          `Skipping symbolic link ${stripControlCharacters(spelledPath)} on import: ${this.toolTarget} files reached through a link are not copied into ${RULESYNC_RULES_RELATIVE_DIR_PATH}.`,
        );
        continue;
      }
      importOnlyFilePaths.push(filePath);
    }
    const managedRules =
      managedFilePaths.length === 0
        ? []
        : await this.buildImportRules({ factory, filePaths: managedFilePaths });
    const importOnlyRules =
      importOnlyFilePaths.length === 0
        ? []
        : await this.buildImportRules({ factory, filePaths: importOnlyFilePaths });

    // A hand-written file the tool itself would skip is skipped here too,
    // with a warning, rather than failing the whole import on it.
    const importableRules = importOnlyRules.filter((rule) => {
      const reason = rule.getImportSkipReason();
      if (reason === undefined) {
        return true;
      }
      this.logger.warn(
        `Skipping ${stripControlCharacters(toPosixPath(join(rule.getRelativeDirPath(), rule.getRelativeFilePath())))} on import: ${reason}`,
      );
      return false;
    });
    return [...managedRules, ...importableRules];
  }

  /**
   * Pattern-discovered rule files (the AGENTS.md standard's nested
   * subproject files). Import only — see `getNestedFileGlobs`.
   */
  private async loadNestedToolRules({
    factory,
    forDeletion,
  }: ToolFileLoadContext): Promise<ToolRule[]> {
    // Never in global mode: the output root is the home directory there, and
    // walking all of it looking for subprojects is both wrong and expensive.
    const patterns = this.global ? undefined : factory.class.getNestedFilePatterns?.();
    if (forDeletion || !patterns || patterns.include.length === 0) {
      return [];
    }

    // Symlinks are not followed. Unlike the fixed-path scans, this one walks
    // the whole project tree, so a symlink committed to a repository could
    // otherwise pull a file from outside the project (a key, a dotfile) into
    // version-controlled `.rulesync/rules/`. Not following them also keeps a
    // pair of directory symlinks from exploding the traversal. A directory the
    // user cannot read, such as a Docker volume owned by root, is skipped:
    // it holds nothing to import, and failing on it would drop every rule.
    //
    // A `.git` boundary stops the walk: a workspace folder can hold other
    // clones, worktrees or submodules, whose instruction files are not this
    // project's subprojects. Such a directory is read as empty, so the trees
    // below it — a whole checkout, with its dependencies and build output — are
    // never walked. The project root is exempt because it normally holds the
    // repository's own `.git`.
    const rootDir = resolve(this.outputRoot);
    const skippedRepositories = new Set<string>();
    const matchedPaths = await findFilesByGlobs(patterns.include, {
      cwd: this.outputRoot,
      type: "file",
      followSymbolicLinks: false,
      ignore: patterns.ignore,
      suppressErrors: true,
      skipDirectory: (dirPath) => {
        if (dirPath === rootDir || !holdsGitEntrySync(dirPath)) {
          return false;
        }
        // Cut out of the walk either way; named in the log only where the
        // scan could have found something.
        if (
          nestedMatchPossibleBelow({
            relativeDirPath: relative(rootDir, dirPath),
            ownedDirPath: patterns.ownedDirPath,
            ownedDirDirectChildrenOnly: patterns.ownedDirDirectChildrenOnly,
          })
        ) {
          skippedRepositories.add(dirPath);
        }
        return true;
      },
    });

    // The walk only asks about the directories it reads, and a pattern with a
    // literal prefix starts below the root, so every match is still checked
    // against the directories above it. This is the rule itself; cutting the
    // walk short above only saves reading what this would drop anyway. The
    // nearest boundary is checked first and cached, since many matches share
    // the same ancestor directories.
    const repositoryCache = new Map<string, string | undefined>();
    const outsideOtherRepositories: string[] = [];
    for (const filePath of matchedPaths) {
      const repository = await findNestedGitRepository({
        directory: dirname(resolve(filePath)),
        rootDir,
        cache: repositoryCache,
      });
      if (repository === undefined) {
        outsideOtherRepositories.push(filePath);
      } else {
        skippedRepositories.add(repository);
      }
    }
    // One line however many there are, and at most
    // `MAX_LISTED_SKIPPED_REPOSITORIES` names in it: a tree of submodules would
    // otherwise print a line each, or one line of any length. Sorted, because
    // the walk meets directories in the order the filesystem lists them.
    //
    // A directory cut out of the walk is named whether or not it holds a rule
    // file, since it is never read to find out, so the line says what was done
    // (it was not scanned) rather than that rules were found and skipped.
    const skippedRepositoryPaths = [...skippedRepositories]
      .map((repository) => stripControlCharacters(toPosixPath(relative(rootDir, repository))))
      .toSorted();
    if (skippedRepositoryPaths.length === 1) {
      this.logger.info(
        `Not scanning ${skippedRepositoryPaths[0]} for rules on import, because it holds its own .git.`,
      );
    } else if (skippedRepositoryPaths.length > 1) {
      const listedPaths = skippedRepositoryPaths.slice(0, MAX_LISTED_SKIPPED_REPOSITORIES);
      const remainingCount = skippedRepositoryPaths.length - listedPaths.length;
      this.logger.info(
        `Not scanning ${skippedRepositoryPaths.length} directories for rules on import, because each holds its own .git: ${listedPaths.join(", ")}${remainingCount > 0 ? ` and ${remainingCount} more` : ""}.`,
      );
    }

    // The project's own statement of what is not its source. Without it a
    // vendored dependency's rule file — third-party content the user
    // deliberately kept untracked — would be copied into version-controlled
    // `.rulesync/rules/`, and targets that concatenate non-root rules into
    // one file would then load it unconditionally.
    const filePaths = filterOutPathsInGitIgnoredDirectories({
      rootDir: this.outputRoot,
      filePaths: outsideOtherRepositories,
      ownedDirPath: patterns.ownedDirPath,
      suppressErrors: true,
      logger: this.logger,
    }).filter((filePath) => {
      // A name holding a backslash would be read back as a separator, which
      // turns `b\\ack/AGENTS.md` into the subproject `b/ack` and makes the next
      // generate write it there. Refused, and said so, rather than re-scoped.
      if (!relativePathHoldsBackslashName({ rootDir: this.outputRoot, filePath })) {
        return true;
      }
      this.logger.warn(
        `Skipping ${quoteForLog(relative(this.outputRoot, filePath))} on import: a name in its path contains a backslash, which Rulesync reads as a path separator.`,
      );
      return false;
    });

    return await this.buildImportRules({ factory, filePaths: filePaths });
  }

  /**
   * Read-only rule roots a tool documents but Rulesync never writes to
   * (Junie's `.junie/rules/*.md` and `.junie/playbook.md`). Import only:
   * since generation never produces them, treating them as deletion
   * candidates would delete hand-authored files rulesync does not own.
   *
   * These are fixed, tool-owned directories, so this scan mirrors the
   * `nonRoot` one below rather than the nested one above: symlinks are
   * followed, because a shared rules tree linked into `.junie/rules` is a
   * supported layout (see `docs/guide/separate-input-root.md` on symlinks
   * and trust). It runs in project scope only — see `importOnlyRoots`.
   */
  private async loadImportOnlyToolRules({
    factory,
    settablePaths,
    forDeletion,
    primaryRootFilePaths,
  }: ToolFileLoadContext): Promise<ToolRule[]> {
    // Project scope only — `ToolRuleSettablePathsGlobal` has no
    // `importOnlyRoots`, so in global mode this narrows away rather than
    // globbing relative directories under the user's home.
    const importOnlyRoots =
      "importOnlyRoots" in settablePaths ? settablePaths.importOnlyRoots : undefined;
    if (forDeletion || !importOnlyRoots || importOnlyRoots.length === 0) {
      return [];
    }

    // A root file that exists has already absorbed these rules on a previous
    // generate (Junie folds non-root rules into `.junie/AGENTS.md`), so
    // re-importing them beside it would duplicate the same content once per
    // import/generate cycle. See `onlyWhenRootAbsent`. Only the tool's own
    // root counts — see `primaryRootFilePaths`.
    const rootFilePath = primaryRootFilePaths[0];

    const scannedPaths: string[] = [];
    const skippedPaths: string[] = [];
    const skippedOutrankingPaths: string[] = [];
    for (const importOnlyRoot of importOnlyRoots) {
      const matchedPaths = await findFilesByGlobs(
        rootRelativeGlob(
          importOnlyRoot.relativeDirPath,
          importOnlyRoot.relativeFilePath ?? `*.${factory.meta.extension}`,
        ),
        { cwd: this.outputRoot, type: "file" },
      );
      if (importOnlyRoot.onlyWhenRootAbsent === true && rootFilePath !== undefined) {
        (importOnlyRoot.outranksRoot === true ? skippedOutrankingPaths : skippedPaths).push(
          ...matchedPaths,
        );
        continue;
      }
      scannedPaths.push(...matchedPaths);
    }

    // Left unreported these look imported but silently are not, and the
    // tool no longer reads them either — a state worth acting on. The
    // names come off the filesystem, so they are stripped of control
    // characters before reaching a terminal, and the list is capped so a
    // large rules directory cannot turn one warning into a wall of text.
    if (skippedPaths.length > 0 && rootFilePath !== undefined) {
      this.logger.warn(
        `Not importing ${this.formatCappedPathList(skippedPaths)} for ${this.toolTarget}: ${stripControlCharacters(relative(this.outputRoot, rootFilePath))} exists, and the tool reads that file exclusively. Delete them once you have checked that content is in the root file, or move it into ${RULESYNC_RULES_RELATIVE_DIR_PATH} if it is not.`,
      );
    }

    // The tool reads these instead of the root file, so the root file just
    // imported is the one it ignores.
    if (skippedOutrankingPaths.length > 0 && rootFilePath !== undefined) {
      const rootName = stripControlCharacters(relative(this.outputRoot, rootFilePath));
      this.logger.warn(
        `Not importing ${this.formatCappedPathList(skippedOutrankingPaths)} for ${this.toolTarget}: ${rootName} is imported instead, but ${this.toolTarget} reads ${skippedOutrankingPaths.length === 1 ? "that file" : "those files"} in place of ${rootName} when both exist. Move any content only it has into ${RULESYNC_RULES_RELATIVE_DIR_PATH} and delete it, so the generated ${rootName} takes effect.`,
      );
    }

    return await this.buildImportRules({ factory, filePaths: scannedPaths });
  }

  /**
   * Whether import keeps a non-root file that `nonRootImportGlob` matched with
   * an extension other than the one rulesync writes (e.g. `foo.mdc`). Such a
   * file imports under the written extension (`foo.md`), so when that twin
   * also exists the twin wins and this file is skipped with a warning, instead
   * of the two overwriting each other in an unspecified order.
   */
  private keepAlternateExtensionImport({
    factory,
    filePath,
    scannedPaths,
  }: {
    factory: ToolRuleFactory;
    filePath: string;
    scannedPaths: string[];
  }): boolean {
    const writtenExtension = `.${factory.meta.extension}`;
    if (factory.meta.nonRootImportGlob === undefined || filePath.endsWith(writtenExtension)) {
      return true;
    }
    const twin = join(
      dirname(filePath),
      `${basename(filePath).replace(/\.[^.]+$/, "")}${writtenExtension}`,
    );
    // Case-insensitive, like the rulesync-name collision check: on macOS and
    // Windows `Foo.md` and `foo.mdc` import to one rulesync file.
    const twinKey = twin.toLowerCase();
    const existingTwin = scannedPaths.find((scanned) => scanned.toLowerCase() === twinKey);
    if (existingTwin === undefined) {
      return true;
    }
    this.logger.warn(
      `Not importing ${this.formatCappedPathList([filePath])} for ${this.toolTarget}: ${this.formatCappedPathList([existingTwin])} imports to the same rulesync rule and is imported instead. Merge any content only it has into that file and delete it.`,
    );
    return false;
  }

  /** The non-root rules under the tool's non-root directory, for import or deletion. */
  private async loadNonRootToolRules({
    factory,
    settablePaths,
    forDeletion,
  }: ToolFileLoadContext): Promise<ToolRule[]> {
    if (!settablePaths.nonRoot) {
      return [];
    }

    const nonRootOutputRoot = join(this.outputRoot, settablePaths.nonRoot.relativeDirPath);
    const isSharedGlobalNonRootDir = this.global && factory.meta.sharedGlobalNonRootDir === true;
    const nonRootFilePaths = await findFilesByGlobs(
      !forDeletion && factory.meta.nonRootImportGlob !== undefined
        ? factory.meta.nonRootImportGlob
        : `${isSharedGlobalNonRootDir ? "" : "**/"}*.${factory.meta.extension}`,
      {
        cwd: nonRootOutputRoot,
        followSymbolicLinks: !forDeletion,
        skipDirectory:
          this.toolTarget === "cline" && !this.global
            ? (dirPath) => isClineNonRuleDir({ dirPath, rulesDirPath: nonRootOutputRoot })
            : undefined,
      },
    );

    if (forDeletion) {
      return this.buildNonRootDeletionRules({
        factory,
        filePaths: nonRootFilePaths,
        nonRootOutputRoot,
        relativeDirPath: settablePaths.nonRoot.relativeDirPath,
      });
    }

    const modularRootRelative = settablePaths.nonRoot.relativeDirPath;

    // When the root file lives in the same directory as the non-root files
    // (e.g. Kiro's global steering, where the root is `~/.kiro/steering/
    // product.md` alongside the non-root `~/.kiro/steering/*.md`), the
    // non-root glob also matches the root file. Exclude it here so the root
    // rule is not imported a second time as a non-root rule.
    const rootFileNameInSameDir =
      settablePaths.root?.relativeDirPath === settablePaths.nonRoot.relativeDirPath
        ? settablePaths.root?.relativeFilePath
        : undefined;

    const scannedRelativeFilePaths = nonRootFilePaths.map((filePath) =>
      relative(nonRootOutputRoot, filePath),
    );
    const nonRootPathsForImport = nonRootFilePaths
      .filter((filePath) => {
        const warning = factory.class.getNonRootImportSkipWarning?.({
          relativeFilePath: relative(nonRootOutputRoot, filePath),
          nonRootRelativeDirPath: modularRootRelative,
          scannedRelativeFilePaths,
        });
        if (warning !== undefined) {
          this.logger.warn(warning);
        }
        return warning === undefined;
      })
      .filter(
        (filePath) =>
          rootFileNameInSameDir === undefined ||
          relative(nonRootOutputRoot, filePath) !== rootFileNameInSameDir,
      )
      .filter((filePath) =>
        this.keepAlternateExtensionImport({ factory, filePath, scannedPaths: nonRootFilePaths }),
      );

    const alternateExtensionPaths = nonRootPathsForImport.filter(
      (filePath) => !filePath.endsWith(`.${factory.meta.extension}`),
    );
    if (alternateExtensionPaths.length > 0) {
      // Import-only files rulesync never writes nor deletes (e.g. `.mdc` next
      // to the generated `.md`): the next generate writes a `.md` twin while
      // the original stays in place, and the tool would load both.
      this.logger.warn(
        `Importing ${this.formatCappedPathList(alternateExtensionPaths)} for ${this.toolTarget} as .${factory.meta.extension} rulesync rule(s). Generation writes .${factory.meta.extension} files only and never deletes the originals, so delete them by hand after the next generate, or ${this.toolTarget} keeps loading the stale originals.`,
      );
    }

    const loadedNonRootRules = await Promise.all(
      nonRootPathsForImport.map(async (filePath) => {
        const relativeFilePath = relative(nonRootOutputRoot, filePath);
        checkPathTraversal({
          relativePath: relativeFilePath,
          intendedRootDir: nonRootOutputRoot,
        });
        try {
          return await factory.class.fromFile({
            outputRoot: this.outputRoot,
            relativeDirPath: modularRootRelative,
            relativeFilePath,
            global: this.global,
          });
        } catch (error) {
          // A shared directory holds files other writers own, so one of
          // them being unreadable must not abort the whole import.
          if (!isSharedGlobalNonRootDir) {
            throw error;
          }
          this.logger.warn(
            `Skipping ${stripControlCharacters(join(modularRootRelative, relativeFilePath))} for ${this.toolTarget}: ${formatError(error)}`,
          );
          return undefined;
        }
      }),
    );
    return loadedNonRootRules.filter((rule): rule is ToolRule => rule !== undefined);
  }

  private getClineNonRuleOutputDir(
    relativeFilePath: string,
  ): { reserved: string; spelling: string } | undefined {
    if (this.toolTarget !== "cline" || this.global) {
      return undefined;
    }
    // Reserve case variants regardless of whether they alias a reserved directory on disk.
    const [first, next] = normalize(relativeFilePath).split(sep, 2);
    const reserved = next === undefined ? undefined : findClineNonRuleSubdir(first);
    return first === undefined || reserved === undefined
      ? undefined
      : { reserved, spelling: first };
  }

  /**
   * Implementation of abstract method from FeatureProcessor
   * Return the tool targets that this processor supports
   */
  static getToolTargets({ global = false }: { global?: boolean } = {}): ToolTarget[] {
    if (global) {
      return rulesProcessorToolTargetsGlobal;
    }
    return rulesProcessorToolTargets;
  }

  /**
   * Whether `otherTarget` writes `toolTarget`'s project root file or into its
   * project non-root directory: `agentsmd` and `amp`, for example, both write
   * `AGENTS.md` and `.agents/memories/`. A target's alternative roots and its
   * root mirror (a project-root `AGENTS.md`) count as root files it writes.
   */
  static sharesProjectRulePaths({
    toolTarget,
    otherTarget,
  }: {
    toolTarget: ToolTarget;
    otherTarget: ToolTarget;
  }): boolean {
    const factory = this.getFactory(toolTarget);
    const otherFactory = this.getFactory(otherTarget);
    if (factory === undefined || otherFactory === undefined) {
      return false;
    }
    // A global-only target writes nothing in project scope, whatever project
    // paths its class reports (`rovo` inherits Rovo Dev's).
    if (factory.meta.supportsProject === false || otherFactory.meta.supportsProject === false) {
      return false;
    }
    const toPath = ({
      relativeDirPath,
      relativeFilePath,
    }: {
      relativeDirPath: string;
      relativeFilePath: string;
    }): string => toPosixPath(join(relativeDirPath, relativeFilePath));
    const paths = factory.class.getSettablePaths({ global: false });
    const otherPaths = otherFactory.class.getSettablePaths({ global: false });

    const otherRootFiles = new Set<string>();
    if ("root" in otherPaths && otherPaths.root) {
      otherRootFiles.add(toPath(otherPaths.root));
    }
    if ("alternativeRoots" in otherPaths && otherPaths.alternativeRoots) {
      for (const alternativeRoot of otherPaths.alternativeRoots) {
        otherRootFiles.add(toPath(alternativeRoot));
      }
    }
    if (otherFactory.class.getRootMirror) {
      otherRootFiles.add(AGENTSMD_RULE_FILE_NAME);
    }
    if ("root" in paths && paths.root && otherRootFiles.has(toPath(paths.root))) {
      return true;
    }

    const nonRootDirPath = "nonRoot" in paths ? paths.nonRoot?.relativeDirPath : undefined;
    const otherNonRootDirPath =
      "nonRoot" in otherPaths ? otherPaths.nonRoot?.relativeDirPath : undefined;
    return (
      nonRootDirPath !== undefined &&
      otherNonRootDirPath !== undefined &&
      toPosixPath(join(nonRootDirPath)) === toPosixPath(join(otherNonRootDirPath))
    );
  }

  /**
   * Get the factory for a specific tool target.
   * This is a static version of the internal getFactory for external use.
   * @param target - The tool target. Must be a valid RulesProcessorToolTarget.
   * @returns The factory for the target, or undefined if not found.
   */
  static getFactory(target: ToolTarget): ToolRuleFactory | undefined {
    // Validate that target is supported
    const result = v.safeParse(RulesProcessorToolTargetSchema, target);
    if (!result.success) {
      return undefined;
    }
    return toolRuleFactories.get(result.data);
  }

  private generateToonReferencesSection(toolRules: ToolRule[]): string {
    const toolRulesWithoutRoot = toolRules.filter(
      (rule) => !rule.isRoot() && !rule.isExcludedFromRootReferences(),
    );

    if (toolRulesWithoutRoot.length === 0) {
      return "";
    }

    const lines: string[] = [];
    lines.push(
      "Please also reference the following rules as needed. The list below is provided in TOON format, and `@` stands for the project root directory.",
    );
    lines.push("");

    const rules = toolRulesWithoutRoot.map((toolRule) => {
      const rulesyncRule = toolRule.toRulesyncRule();
      const frontmatter = rulesyncRule.getFrontmatter();

      const rule: {
        path: string;
        description?: string;
        applyTo?: string[];
      } = {
        path: `@${toolRule.getRelativePathFromCwd()}`,
      };

      if (frontmatter.description) {
        rule.description = frontmatter.description;
      }

      if (frontmatter.globs && frontmatter.globs.length > 0) {
        rule.applyTo = frontmatter.globs;
      }

      return rule;
    });

    const toonContent = encodeToonRecords({ name: "rules", records: rules });
    lines.push(toonContent);

    return lines.join("\n") + "\n\n";
  }

  private generateReferencesSection(toolRules: ToolRule[]): string {
    const toolRulesWithoutRoot = toolRules.filter(
      (rule) => !rule.isRoot() && !rule.isExcludedFromRootReferences(),
    );

    if (toolRulesWithoutRoot.length === 0) {
      return "";
    }

    const lines: string[] = [];
    lines.push("Please also reference the following rules as needed:");
    lines.push("");

    for (const toolRule of toolRulesWithoutRoot) {
      // Escape double quotes in description
      const escapedDescription = toolRule.getDescription()?.replace(/"/g, '\\"');
      const globsText = toolRule.getGlobs()?.join(",");

      lines.push(
        `@${toolRule.getRelativePathFromCwd()} description: "${escapedDescription}" applyTo: "${globsText}"`,
      );
    }

    return lines.join("\n") + "\n\n";
  }
}
