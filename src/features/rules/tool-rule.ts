import { join } from "node:path";

import { AGENTSMD_MEMORIES_DIR_PATH } from "../../constants/agentsmd-paths.js";
import {
  RULESYNC_OVERVIEW_FILE_NAME,
  RULESYNC_RULES_RELATIVE_DIR_PATH,
} from "../../constants/rulesync-paths.js";
import { AiFileFromFileParams, AiFileParams, type RemovalOutcome } from "../../types/ai-file.js";
import { ToolFile } from "../../types/tool-file.js";
import { isTargetedByTargets, ToolTarget } from "../../types/tool-targets.js";
import { toPosixPath } from "../../utils/file.js";
import {
  appendCodexReviewSection,
  blankOutCodexReviewSection,
  CODEX_REVIEW_SECTION_END,
  CODEX_REVIEW_SECTION_FILE_NAME,
  CODEX_REVIEW_SECTION_START,
  describeMalformedCodexReviewSection,
  extractCodexReviewSection,
  readsBackCodexReviewSection,
  removeCodexReviewSection,
} from "../shared/codex-review-section.js";
import { parseGeneratedAmpGlobsGate } from "./amp-globs-gate.js";
import { nestedScanExclusionGlobs } from "./nested-scan-exclusions.js";
import {
  describeRuleManagedBlockGuess,
  describeUnclosedRuleManagedBlock,
  findRuleManagedBlockEndInCode,
  removeRuleManagedBlock,
  RULE_MANAGED_BLOCK_END,
  RULE_MANAGED_BLOCK_START,
  spliceRuleManagedBlock,
} from "./rule-managed-block.js";
import { RulesyncRule } from "./rulesync-rule.js";

export type ToolRuleParams = AiFileParams & {
  root?: boolean | undefined;
  /**
   * Marks a tool rule loaded from a tool's separate personal local-root file
   * (e.g. `CLAUDE.local.md`, `AGENTS.local.md`, `.qwen/QWEN.local.md`) so the
   * import flow maps it back to a canonical `localRoot: true` rulesync rule.
   */
  localRoot?: boolean | undefined;
  description?: string | undefined;
  globs?: string[] | undefined;
};

export type ToolRuleFromRulesyncRuleParams = Omit<
  AiFileParams,
  "fileContent" | "relativeFilePath" | "relativeDirPath"
> & {
  rulesyncRule: RulesyncRule;
  global?: boolean;
};

export type ToolRuleFromFileParams = AiFileFromFileParams;

export type ToolRuleForDeletionParams = {
  outputRoot?: string;
  relativeDirPath: string;
  relativeFilePath: string;
  global?: boolean;
};

/**
 * Parameters of the optional static `buildLocalRootFile` hook, implemented by
 * the tools whose `localRootMode` is `separate-local-file` and consumed by the
 * RulesProcessor for both generation and import of the personal local file.
 */
export type ToolRuleBuildLocalRootFileParams = {
  outputRoot: string;
  global: boolean;
  fileName: string;
  body: string;
  /** Where the file was found on import; defaults to the generation path. */
  relativeDirPath: string | undefined;
  /** True when importing an existing local file back to a rulesync rule. */
  localRoot: boolean;
};

/**
 * A fixed-path file (or a file-name glob within one directory) a tool manages
 * beyond its root/non-root rules (e.g. Pi's `APPEND_SYSTEM.md`). Returned by
 * the optional static `getExtraFixedFiles` hook, consumed by the
 * RulesProcessor (import/deletion) and the gitignore derivation.
 */
export type ToolRuleExtraFixedFile = {
  relativeDirPath: string;
  /** A file name, or a file-name glob such as `*.md` for a whole directory. */
  relativeFilePath: string;
  /**
   * Enumerate the file(s) on import only, never for `--delete` and never as
   * a gitignore entry. For a directory the tool shares with hand-written
   * files, where sweeping or ignoring it would touch work rulesync never
   * wrote. Symbolic links are skipped on import for the same reason.
   */
  importOnly?: boolean;
  /**
   * Sweep the directory on `--delete` only in a run that writes a file into
   * it. For a directory rulesync manages like a rules directory once a rule
   * opts into it, but that may hold only hand-written files until then.
   */
  sweepOnlyWhenWritten?: boolean;
};

/**
 * Glob patterns for rule files a tool discovers by pattern rather than at a
 * fixed path (the AGENTS.md standard's nested subproject files). Returned by the
 * optional static `getNestedFilePatterns` hook and consumed by the
 * RulesProcessor on import.
 *
 * Both sides are relative to the project root, which the processor passes as
 * `findFilesByGlobs`'s `cwd`. Embedding the root in the pattern instead would
 * read a project directory named `project(a)` or `project{a,b}` as a glob and
 * silently match nothing.
 *
 * `ignore` is separate from `include` rather than expressed as `!` patterns
 * because it applies to every included pattern, wherever that is listed.
 */
export type ToolRuleNestedFilePatterns = {
  include: string[];
  ignore: string[];
  /**
   * The tool-owned directory each match sits in (e.g. `.trae/rules`), for a
   * target whose nested unit is a directory rather than a file. The gitignore
   * filter then skips testing that directory's last segment, because `rulesync
   * gitignore` ignores that directory itself.
   */
  ownedDirPath?: string;
  /**
   * Set when `include` matches only the direct children of `ownedDirPath`
   * (Antigravity ignores files in subfolders of a rules directory), so no
   * match can lie in a subdirectory of it.
   */
  ownedDirDirectChildrenOnly?: boolean;
};

/**
 * A read-only rule root consulted on import alone: a directory whose rule files
 * are all imported (`relativeFilePath` omitted), or a single fixed file.
 *
 * Unlike `nonRoot`, nothing here is ever generated, so nothing here is ever an
 * orphan-deletion candidate or a gitignore entry either — `gitignore-derive.ts`
 * walks `root` and `alternativeRoots` only. This is the rules-side counterpart
 * of the skills-side `importOnlySkillRoots`, and it exists for read paths a
 * tool documents but Rulesync deliberately does not write to, such as Junie's
 * `.junie/rules/*.md` and `.junie/playbook.md` — files Junie combines with a
 * project-root `AGENTS.md`, and never reads once the `.junie/AGENTS.md` that
 * Rulesync generates is present.
 */
export type ToolRuleImportOnlyRoot = {
  relativeDirPath: string;
  /** Omitted to import every rule file directly inside `relativeDirPath`. */
  relativeFilePath?: string;
  /**
   * Scan this root only while the tool's own root file is missing, mirroring a
   * tool whose multi-file layout is a fallback rather than an addition (Junie
   * reads `.junie/AGENTS.md` "exclusively" once it exists). Only the root in
   * `root` counts; a legacy root reached through `alternativeRoots` does not,
   * because Rulesync never writes it and the tool ranks it below this layout.
   *
   * Without the gate, a root file that already folds these rules in would be
   * re-imported alongside them, and the next generate would fold the same
   * content in a second time — once per import/generate cycle. It also keeps a
   * file such as `.junie/rules/overview.md` from claiming the rulesync root
   * rule's own output path.
   */
  onlyWhenRootAbsent?: boolean;
  /**
   * The tool reads this root instead of its own root file when both exist
   * (Warp: "If both `WARP.md` and `AGENTS.md` exist in the same directory,
   * `WARP.md` takes priority"). Generating the root file then does not stop the
   * tool reading this one, so the generate-side "will no longer be read"
   * warning skips it, and the import-side skip warning says that the imported
   * root file is the one the tool ignores. Only meaningful together with
   * `onlyWhenRootAbsent: true`, which decides whether the root is scanned at
   * all. The tool's `fromFile` may read such a root as its root rule (Warp's
   * `WARP.md`), not only as a non-root rule.
   */
  outranksRoot?: boolean;
};

export type ToolRuleSettablePaths = {
  root?: {
    relativeDirPath: string;
    relativeFilePath: string;
  };
  /** Fallback root paths tried when the primary root file is not found. Primary root always takes precedence. */
  alternativeRoots?: Array<{
    relativeDirPath: string;
    relativeFilePath: string;
  }>;
  /**
   * Read-only roots scanned on import only. See {@link ToolRuleImportOnlyRoot}.
   *
   * Project scope only, and deliberately absent from
   * {@link ToolRuleSettablePathsGlobal}: these are relative directories globbed
   * under the output root, and in global mode that root is the user's home
   * directory. A root of `"."` there would sweep every stray markdown file in
   * `~` into `.rulesync/rules/` and from there into every tool's rule file. The
   * type is what keeps that unreachable rather than a convention.
   */
  importOnlyRoots?: ToolRuleImportOnlyRoot[];
  nonRoot: {
    relativeDirPath: string;
  };
};

/** Settable paths of a tool that writes only a root rule file. */
export type ToolRuleRootOnlySettablePaths = Pick<ToolRuleSettablePaths, "root"> & {
  root: {
    relativeDirPath: string;
    relativeFilePath: string;
  };
  nonRoot?: undefined;
};

export type ToolRuleSettablePathsGlobal = {
  root: {
    relativeDirPath: string;
    relativeFilePath: string;
  };
  /** Fallback root paths tried when the primary root file is not found. Primary root always takes precedence. */
  alternativeRoots?: Array<{
    relativeDirPath: string;
    relativeFilePath: string;
  }>;
  /**
   * Optional non-root rules directory for global scope. Most tools have no
   * user-scoped modular-rules location and leave this unset, but tools that do
   * (e.g. Claude Code's `~/.claude/rules/`) set it so global non-root rules are
   * generated instead of being silently dropped.
   */
  nonRoot?: {
    relativeDirPath: string;
  };
};

type BuildToolRuleParamsParams = ToolRuleFromRulesyncRuleParams & {
  rootPath?: {
    relativeDirPath: string;
    relativeFilePath: string;
  };
  nonRootPath?:
    | {
        relativeDirPath: string;
      }
    | undefined;
};

type BuildToolRuleParamsResult = Omit<ToolRuleParams, "root"> & {
  root: boolean;
};

export abstract class ToolRule extends ToolFile {
  protected readonly root: boolean;
  protected readonly localRoot: boolean;
  protected readonly description?: string | undefined;
  protected readonly globs?: string[] | undefined;

  constructor({ root = false, localRoot = false, description, globs, ...rest }: ToolRuleParams) {
    super(rest);
    this.root = root;
    this.localRoot = localRoot;
    this.description = description;
    this.globs = globs;
  }

  /**
   * Whether the write phase fences the generated content and keeps what the
   * existing file holds outside the fence (`preserveUnmanagedRuleContent`).
   * Set by the rules processor on the root rule files it emits.
   */
  private preservesUnmanagedContent = false;

  /** See {@link ToolRule.preservesUnmanagedContent}. */
  enableUnmanagedContentPreservation(): void {
    this.preservesUnmanagedContent = true;
  }

  isPreservingUnmanagedContent(): boolean {
    return this.preservesUnmanagedContent;
  }

  /**
   * Whether this file is the project-root `AGENTS.md`, where the `checks`
   * feature keeps the Codex review section (`codex-review-section.ts`) that
   * every rewrite and removal of the file has to leave in place.
   */
  mayHoldCodexReviewSection(): boolean {
    return !this.global && this.getRelativePathFromCwd() === CODEX_REVIEW_SECTION_FILE_NAME;
  }

  /**
   * A root rule file is left as it is when what rulesync owns in it could not
   * be told apart from the rest: under `preserveUnmanagedRuleContent`, its
   * fence has a start marker and no end marker outside code blocks. The project-root `AGENTS.md`
   * is also left as it is when the Codex review section the checks feature
   * keeps there could not be told apart from the rules afterwards: its marker
   * lines do not form exactly one section, or the rules bring a marker line of
   * their own (one outside a closed code block), which the next run would read
   * as the section's boundary.
   */
  override describeWriteRefusal({
    existingContent,
    generatedContent,
  }: {
    existingContent: string | null;
    generatedContent: string;
  }): string | undefined {
    const existingRefusal =
      existingContent === null
        ? undefined
        : this.describeExistingContentRefusal({ existingContent, generatedContent });
    if (existingRefusal !== undefined) {
      return existingRefusal;
    }
    if (!this.mayHoldCodexReviewSection()) {
      return undefined;
    }
    // Also for a file that does not exist yet: the rules alone must not write
    // a marker line the next run would read as the section's.
    const written = this.composeWrittenContent({ existingContent, generatedContent });
    const expected =
      existingContent === null ? undefined : extractCodexReviewSection(existingContent);
    if (readsBackCodexReviewSection({ written, expected })) {
      return undefined;
    }
    return (
      `a root rule holds a line that reads as one of the markers of the Codex review section ` +
      `the checks feature keeps there (${CODEX_REVIEW_SECTION_START} / ${CODEX_REVIEW_SECTION_END}). ` +
      `Remove or reword that line, or quote it inside a closed code block.`
    );
  }

  /**
   * The refusals that depend on what the file holds now: Codex review section
   * markers that do not form exactly one section, and a fence whose end marker
   * is gone (see {@link describeWriteRefusal}).
   */
  private describeExistingContentRefusal({
    existingContent,
    generatedContent,
  }: {
    existingContent: string;
    generatedContent: string;
  }): string | undefined {
    const malformed = this.mayHoldCodexReviewSection()
      ? describeMalformedCodexReviewSection(existingContent)
      : undefined;
    if (malformed !== undefined) {
      return (
        `${malformed}. Fix the Codex review section markers by hand so rulesync can tell the ` +
        `checks section apart from the rules.`
      );
    }
    if (!this.preservesUnmanagedContent) {
      return undefined;
    }
    // Decided on the very content the splice gets (see composeWrittenContent),
    // so the two cannot read the fence differently; only the line numbers the
    // reason names come from the file as it stands.
    return describeUnclosedRuleManagedBlock({
      existingContent: this.existingRuleContent(existingContent),
      generatedContent,
      numberedContent: this.ruleContentWithLineNumbers(existingContent),
    });
  }

  /**
   * The project-root `AGENTS.md` also holds the checks feature's Codex review
   * section, which that feature may still write when the rules are refused, so
   * the warning names the rules' part of the file only.
   */
  override describeRefusedWriteSubject(shownPath: string): string {
    return this.mayHoldCodexReviewSection() ? `the rule content of ${shownPath}` : shownPath;
  }

  /**
   * In the project-root `AGENTS.md`, the rules' part of the file: a file that
   * holds only the Codex review section — which the checks feature, run before
   * the rules, may have just created — holds no rule content to leave as it is.
   */
  override hasRefusedWriteSubject(existingContent: string | null): boolean {
    if (!this.mayHoldCodexReviewSection()) {
      return super.hasRefusedWriteSubject(existingContent);
    }
    return (
      super.hasRefusedWriteSubject(existingContent) &&
      this.existingRuleContent(existingContent ?? "").trim() !== ""
    );
  }

  override composeWrittenContent({
    existingContent,
    generatedContent,
  }: {
    existingContent: string | null;
    generatedContent: string;
  }): string {
    if (existingContent === null || !this.mayHoldCodexReviewSection()) {
      return this.composeRuleContent({ existingContent, generatedContent });
    }
    // Marker lines that do not form exactly one section: which text belongs
    // to the checks feature cannot be told, so the file is left as it is (see
    // describeWriteRefusal) rather than rewritten over that text.
    if (describeMalformedCodexReviewSection(existingContent) !== undefined) {
      return existingContent;
    }
    const section = extractCodexReviewSection(existingContent);
    if (section === undefined) {
      return this.composeRuleContent({ existingContent, generatedContent });
    }
    // The section is the checks feature's: it is taken out before the rule
    // content is composed and put back at the end, so a rules-only generate
    // never drops it and a full generate (checks writes first) stays stable.
    const composed = this.composeRuleContent({
      existingContent: this.existingRuleContent(existingContent),
      generatedContent,
    });
    return appendCodexReviewSection({ content: composed, section });
  }

  private composeRuleContent({
    existingContent,
    generatedContent,
  }: {
    existingContent: string | null;
    generatedContent: string;
  }): string {
    if (!this.preservesUnmanagedContent) {
      return generatedContent;
    }
    return spliceRuleManagedBlock({ existingContent, generatedContent });
  }

  /**
   * Under `preserveUnmanagedRuleContent`, what the splice guesses about the
   * fence (see `describeRuleManagedBlockGuess`). Decided on the very content
   * the splice gets, as `describeWriteRefusal` is; only the line number named
   * comes from the file as it stands.
   */
  override describeWriteWarning({
    existingContent,
    generatedContent,
    preview,
  }: {
    existingContent: string | null;
    generatedContent: string;
    preview: boolean;
  }): string | undefined {
    if (!this.preservesUnmanagedContent || existingContent === null) {
      return undefined;
    }
    return describeRuleManagedBlockGuess({
      existingContent: this.existingRuleContent(existingContent),
      generatedContent,
      preview,
      numberedContent: this.ruleContentWithLineNumbers(existingContent),
    });
  }

  /**
   * For `import` under `preserveUnmanagedRuleContent`: a warning when only the
   * text up to an end-marker line inside a code block is read as the fenced
   * part (see `extractRuleManagedBlock`), or `undefined`.
   */
  describeFencedImportWarning(): string | undefined {
    const endInCode = findRuleManagedBlockEndInCode(
      this.ruleContentWithLineNumbers(this.getFileContent()),
    );
    if (endInCode === undefined) {
      return undefined;
    }
    const { startLine, endLine } = endInCode;
    return (
      `no \`${RULE_MANAGED_BLOCK_END}\` line outside code blocks follows its ` +
      `\`${RULE_MANAGED_BLOCK_START}\` line (line ${startLine}), so line ${endLine}, inside a code ` +
      `block, was taken as the end marker and only the text between them was imported. If line ` +
      `${endLine} quotes the marker instead, put the end marker back where the generated block ` +
      `ends and import again.`
    );
  }

  /**
   * `existingContent` as the rules splice reads it (see
   * {@link existingRuleContent}), but with the Codex review section blanked
   * out instead of taken out, so its line numbers are the file's.
   */
  private ruleContentWithLineNumbers(existingContent: string): string {
    return this.mayHoldCodexReviewSection()
      ? blankOutCodexReviewSection(existingContent)
      : existingContent;
  }

  /**
   * The part of `existingContent` the rules compose their content from: all
   * of it but the Codex review section the checks feature keeps in the
   * project-root `AGENTS.md` (see `composeWrittenContent`).
   */
  private existingRuleContent(existingContent: string): string {
    if (!this.mayHoldCodexReviewSection()) {
      return existingContent;
    }
    return removeCodexReviewSection(existingContent) ?? existingContent;
  }

  override keepsContentOnRemoval(): boolean {
    return this.preservesUnmanagedContent || this.mayHoldCodexReviewSection();
  }

  /**
   * Under `preserveUnmanagedRuleContent`, removing a root rule file takes out
   * only the fenced block and keeps the hand-written rest; a file with nothing
   * else left is deleted. A file without a fence is not rulesync's any more —
   * the hand-written rest of an earlier removal, or a file written before the
   * option was on — so it is left in place.
   */
  override composeContentAfterRemoval({
    existingContent,
  }: {
    existingContent: string;
  }): RemovalOutcome {
    if (!this.mayHoldCodexReviewSection()) {
      return this.composeRuleContentAfterRemoval({ existingContent });
    }
    // See composeWrittenContent: with malformed markers nothing is touched.
    if (describeMalformedCodexReviewSection(existingContent) !== undefined) {
      return { action: "keep" };
    }
    const section = extractCodexReviewSection(existingContent);
    if (section === undefined) {
      return this.composeRuleContentAfterRemoval({ existingContent });
    }
    // Removing the rules takes out what is theirs and leaves the checks
    // feature's Codex review section behind, alone if nothing else is left.
    const outcome = this.composeRuleContentAfterRemoval({
      existingContent: this.existingRuleContent(existingContent),
    });
    switch (outcome.action) {
      case "keep":
        return outcome;
      case "delete":
        return { action: "rewrite", content: section };
      case "rewrite": {
        // The removed rules may have opened the file, so the blank lines they
        // leave at the top go with them.
        const rest = outcome.content.replace(/^(?:[ \t]*\r?\n)+/, "");
        return {
          action: "rewrite",
          content:
            rest.trim() === "" ? section : appendCodexReviewSection({ content: rest, section }),
        };
      }
    }
  }

  private composeRuleContentAfterRemoval({
    existingContent,
  }: {
    existingContent: string;
  }): RemovalOutcome {
    if (!this.preservesUnmanagedContent) {
      return { action: "delete" };
    }
    const rest = removeRuleManagedBlock(existingContent);
    if (rest === undefined) {
      return { action: "keep" };
    }
    if (rest.trim() === "") {
      return { action: "delete" };
    }
    return { action: "rewrite", content: rest };
  }

  static getSettablePaths(
    _options: { global?: boolean } = {},
  ): ToolRuleSettablePaths | ToolRuleSettablePathsGlobal {
    throw new Error("Please implement this method in the subclass.");
  }

  static async fromFile(_params: ToolRuleFromFileParams | undefined): Promise<ToolRule> {
    throw new Error("Please implement this method in the subclass.");
  }

  /**
   * Create a minimal instance for deletion purposes.
   * This method does not read or parse file content, making it safe to use
   * even when files have old/incompatible formats.
   */
  static forDeletion(_params: ToolRuleForDeletionParams): ToolRule {
    throw new Error("Please implement this method in the subclass.");
  }

  static fromRulesyncRule(_params: ToolRuleFromRulesyncRuleParams): ToolRule {
    throw new Error("Please implement this method in the subclass.");
  }

  protected static buildToolRuleParamsDefault({
    outputRoot = process.cwd(),
    rulesyncRule,
    validate = true,
    rootPath = { relativeDirPath: ".", relativeFilePath: "AGENTS.md" },
    nonRootPath,
  }: BuildToolRuleParamsParams): BuildToolRuleParamsResult {
    const fileContent = rulesyncRule.getBody();
    const isRoot = rulesyncRule.getFrontmatter().root ?? false;

    if (isRoot) {
      return {
        outputRoot,
        relativeDirPath: rootPath.relativeDirPath,
        relativeFilePath: rootPath.relativeFilePath,
        fileContent,
        validate,
        root: true,
        description: rulesyncRule.getFrontmatter().description,
        globs: rulesyncRule.getFrontmatter().globs,
      };
    }

    if (!nonRootPath) {
      throw new Error(`nonRoot path is not set for ${rulesyncRule.getRelativeFilePath()}`);
    }

    return {
      outputRoot,
      relativeDirPath: nonRootPath.relativeDirPath,
      relativeFilePath: rulesyncRule.getRelativeFilePath(),
      fileContent,
      validate,
      root: false,
      description: rulesyncRule.getFrontmatter().description,
      globs: rulesyncRule.getFrontmatter().globs,
    };
  }

  protected static buildToolRuleParamsAgentsmd({
    outputRoot = process.cwd(),
    rulesyncRule,
    validate = true,
    rootPath = { relativeDirPath: ".", relativeFilePath: "AGENTS.md" },
    nonRootPath = { relativeDirPath: AGENTSMD_MEMORIES_DIR_PATH },
    global = false,
  }: BuildToolRuleParamsParams): BuildToolRuleParamsResult {
    const params = this.buildToolRuleParamsDefault({
      outputRoot,
      rulesyncRule,
      validate,
      rootPath,
      nonRootPath,
    });

    // Project scope only; the global root has no workspace to nest under, so a
    // global non-root rule keeps the adapter's own non-root path.
    const rulesyncFrontmatter = rulesyncRule.getFrontmatter();
    if (!global && !rulesyncFrontmatter.root && rulesyncFrontmatter.agentsmd?.subprojectPath) {
      params.relativeDirPath = join(rulesyncFrontmatter.agentsmd.subprojectPath);
      params.relativeFilePath = "AGENTS.md";
    }

    return params;
  }

  /**
   * Patterns for the per-directory instruction files of a target that walks the
   * directory tree to find them (the AGENTS.md standard's nested discovery, and
   * the vendor-specific variants that copy it). The project root file is
   * excluded because it is enumerated separately as the root rule.
   *
   * Import-only. The matches are hand-authored files anywhere in the tree rather
   * than files under a rulesync-owned directory, so enumerating them for
   * `--delete` would sweep away work rulesync never wrote.
   */
  protected static buildNestedFilePatterns({
    fileName,
  }: {
    fileName: string;
  }): ToolRuleNestedFilePatterns {
    return {
      include: [`**/${fileName}`],
      ignore: [
        // Enumerated separately as the root rule.
        fileName,
        "**/.*/**",
        ...nestedScanExclusionGlobs(),
      ],
    };
  }

  /**
   * The subproject directory a nested per-directory file scopes, or `undefined`
   * when this rule is not one: the project or global root file, a file inside a
   * tool-owned dot directory, or — when `fileName` is given — a modular file
   * that merely shares a directory with the nested ones.
   */
  protected getNestedSubprojectPath({ fileName }: { fileName?: string } = {}): string | undefined {
    if (this.isRoot() || (fileName !== undefined && this.getRelativeFilePath() !== fileName)) {
      return undefined;
    }
    const relativeDirPath = toPosixPath(this.getRelativeDirPath());
    if (relativeDirPath === "." || relativeDirPath === "" || relativeDirPath.startsWith(".")) {
      return undefined;
    }
    return relativeDirPath;
  }

  /**
   * The rulesync rule for a nested `AGENTS.md` — the AGENTS.md standard's own
   * per-directory file, which several targets read from the same path.
   *
   * Every nested file has the same name, so the rulesync file is named after
   * the directory it scopes and carries `agentsmd.subprojectPath` to send it
   * back there on the next generate. A subproject that would claim the
   * reserved root-rule name gets a suffix instead: overwriting `overview.md`
   * would drop the root rule entirely, and the next `--delete` would then
   * remove the root `AGENTS.md` along with it. Compared case-insensitively:
   * on a case-insensitive filesystem an `Overview/` subproject would otherwise
   * still land on the root rule's file.
   *
   * Shared rather than per-target so that importing the same file through two
   * targets that both read it produces one rulesync rule, not two copies under
   * different names.
   */
  protected toRulesyncRuleNestedAgentsmd({
    subprojectPath,
  }: {
    subprojectPath: string;
  }): RulesyncRule {
    const slug = subprojectPath.replaceAll("/", "-");
    const derivedName = `${slug}.md`;
    const { globs, body } = parseGeneratedAmpGlobsGate({
      fileContent: this.getFileContent(),
      filePath: this.getFilePath(),
      subprojectPath,
    });
    return new RulesyncRule({
      outputRoot: process.cwd(),
      relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
      relativeFilePath:
        derivedName.toLowerCase() === RULESYNC_OVERVIEW_FILE_NAME.toLowerCase()
          ? `${slug}-agents.md`
          : derivedName,
      frontmatter: {
        root: false,
        targets: ["*"],
        description: this.getDescription(),
        globs: globs ?? [`${subprojectPath}/**/*`],
        agentsmd: { subprojectPath },
      },
      body,
    });
  }

  abstract toRulesyncRule(): RulesyncRule;

  protected toRulesyncRuleDefault({
    body,
    globs,
  }: { body?: string; globs?: string[] } = {}): RulesyncRule {
    return new RulesyncRule({
      outputRoot: process.cwd(),
      relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
      relativeFilePath: this.isRoot() ? RULESYNC_OVERVIEW_FILE_NAME : this.getRelativeFilePath(),
      frontmatter: {
        root: this.isRoot(),
        targets: ["*"],
        description: this.description,
        globs: this.globs ?? globs ?? (this.isRoot() ? ["**/*"] : []),
      },
      body: body ?? this.getFileContent(),
    });
  }

  isRoot(): boolean {
    return this.root;
  }

  isLocalRoot(): boolean {
    return this.localRoot;
  }

  /**
   * Convert a tool's separate personal local-root file (see
   * {@link ToolRuleParams.localRoot}) back to a canonical `localRoot: true`
   * rulesync rule. The rulesync file keeps the tool-side basename
   * (`CLAUDE.local.md`, `AGENTS.local.md`, ...), which the derived `.gitignore`
   * already covers via `.rulesync/rules/*.local.md`, so personal content stays
   * untracked after import.
   *
   * `targets` is scoped to the importing tool rather than `"*"`. A wildcard
   * would spread the personal content to every tool on the next generate —
   * including being appended into the committed root file of tools without a
   * separate local file — and a multi-target import would produce several
   * wildcard localRoot rules, which the per-target validation rejects.
   */
  toLocalRootRulesyncRule({ targets }: { targets: ToolTarget[] }): RulesyncRule {
    return new RulesyncRule({
      outputRoot: this.getOutputRoot(),
      relativeDirPath: RULESYNC_RULES_RELATIVE_DIR_PATH,
      relativeFilePath: this.getRelativeFilePath(),
      frontmatter: {
        root: false,
        localRoot: true,
        targets,
        globs: [],
      },
      body: this.getFileContent(),
      validate: true,
    });
  }

  /**
   * Whether this rule must be left out of the root rule's reference/MCP
   * instruction listings even though it is a non-root survivor. Used by files
   * the tool loads through its own mechanism (e.g. Pi's `APPEND_SYSTEM.md`,
   * which Pi appends to the system prompt itself — referencing it from
   * `AGENTS.md` would double-load the content).
   */
  isExcludedFromRootReferences(): boolean {
    return false;
  }

  /**
   * Whether this rule's output can be concatenated with other rules that
   * resolve to the same path: by default, when it does not start with a
   * frontmatter block, which would end up mid-body where the tool no longer
   * reads it. A file that never has frontmatter (Claude Code's `loop.md`)
   * composes even when a body starts with a `---` horizontal rule.
   */
  composesAsPlainMarkdown(): boolean {
    return !/^---\r?\n/.test(this.getFileContent());
  }

  /**
   * Why this imported file must not become a rulesync rule, or `undefined`
   * to import it. Checked for extra fixed files, whose directories also hold hand-written files: one the tool itself would
   * skip (e.g. a Qwen Code output style with a reserved name) is skipped with
   * a warning instead of failing the whole import.
   */
  getImportSkipReason(): string | undefined {
    return undefined;
  }

  getDescription(): string | undefined {
    return this.description;
  }

  getGlobs(): string[] | undefined {
    return this.globs;
  }

  /**
   * The target a subclass is generated for. When it is set, the default
   * `isTargetedByRulesyncRule` checks a rule's `targets` against it. Static
   * fields are inherited, so a subclass that has a target of its own must
   * declare it rather than rely on its parent's.
   */
  protected static readonly toolTarget: ToolTarget | undefined = undefined;

  static isTargetedByRulesyncRule(rulesyncRule: RulesyncRule): boolean {
    if (this.toolTarget === undefined) {
      throw new Error("Please implement this method in the subclass.");
    }
    return this.isTargetedByRulesyncRuleDefault({ rulesyncRule, toolTarget: this.toolTarget });
  }

  protected static isTargetedByRulesyncRuleDefault({
    rulesyncRule,
    toolTarget,
  }: {
    rulesyncRule: RulesyncRule;
    toolTarget: ToolTarget;
  }): boolean {
    return isTargetedByTargets({ targets: rulesyncRule.getFrontmatter().targets, toolTarget });
  }
}
