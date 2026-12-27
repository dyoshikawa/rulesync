import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { basename, dirname, join, posix } from "node:path";

import { dump } from "js-yaml";

import {
  ROVODEV_DIR,
  ROVODEV_PROMPTS_DIR_PATH,
  ROVODEV_PROMPTS_FILE_NAME,
} from "../../constants/rovodev-paths.js";
import { AiFileParams, ValidationResult } from "../../types/ai-file.js";
import {
  refusesWriteOutsideRoot,
  warnIfWriteFollowsLink,
  writeRefusalReason,
} from "../../types/feature-processor.js";
import { ToolFile } from "../../types/tool-file.js";
import type { ToolTarget } from "../../types/tool-targets.js";
import { formatError } from "../../utils/error.js";
import {
  readFileContent,
  readFileContentOrNull,
  toPosixPath,
  writeFileContent,
} from "../../utils/file.js";
import { type Logger, warnWithFallback } from "../../utils/logger.js";
import { formatParseErrorSafely } from "../../utils/parse-error.js";
import { recordPreviewWrite } from "../../utils/preview-write-overlay.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";
import { isPlainObject, isRecord } from "../../utils/type-guards.js";
import { loadYaml } from "../../utils/yaml.js";
import { relativizeContentFile } from "./rovodev-content-file.js";
import { RulesyncCommand, RulesyncCommandFrontmatter } from "./rulesync-command.js";
import {
  describeAfterOrphanSweepWrite,
  ToolCommand,
  ToolCommandAfterOrphanSweepParams,
  ToolCommandAfterOrphanSweepResult,
  ToolCommandForDeletionParams,
  ToolCommandFromFileParams,
  ToolCommandFromRulesyncCommandParams,
  ToolCommandIndexBlockingOrphanSweepParams,
  ToolCommandSettablePaths,
} from "./tool-command.js";

export type RovodevCommandParams = {
  name: string;
  description: string;
  body: string;
} & Omit<AiFileParams, "fileContent">;

/**
 * Rovo Dev CLI "saved prompts": a file-based custom-command surface made of a
 * `prompts.yml` manifest (`{ name, description, content_file }` entries) plus
 * per-prompt Markdown content files, discovered in repo-root `.rovodev/`, cwd
 * `.rovodev/`, and global `~/.rovodev/`, and invoked via `/prompts [title] [extra]`.
 *
 * This class represents a single prompt's **content file** — pure Markdown,
 * no frontmatter — written to `.rovodev/prompts/<name>.md` (project) or
 * `~/.rovodev/prompts/<name>.md` (global). The `name`/`description` are kept
 * on the instance (not serialized into the content file itself) so that
 * {@link RovodevCommand.getAuxiliaryFiles} can build the sibling
 * `prompts.yml` manifest that indexes every generated prompt.
 *
 * @see https://support.atlassian.com/rovo/docs/save-and-reuse-a-prompt-in-rovo-dev-cli/
 * @see https://support.atlassian.com/rovo/docs/rovo-dev-cli-commands/
 */
export class RovodevCommand extends ToolCommand {
  /** The user-level config directory; Rovo CLI reads `~/.rovo/`. */
  protected static readonly globalConfigDir: string = ROVODEV_DIR;
  protected static readonly toolTarget: ToolTarget = "rovodev";
  /** The product named in messages. */
  protected static readonly displayName: string = "Rovo Dev";

  private readonly name: string;
  private readonly description: string;
  private readonly body: string;

  constructor({ name, description, body, ...rest }: RovodevCommandParams) {
    super({ ...rest, fileContent: body });
    this.name = name;
    this.description = description;
    this.body = body;

    if (rest.validate) {
      const result = this.validate();
      if (!result.success) {
        throw result.error;
      }
    }
  }

  static getSettablePaths({ global = false }: { global?: boolean } = {}): ToolCommandSettablePaths {
    return {
      relativeDirPath: global ? join(this.globalConfigDir, "prompts") : ROVODEV_PROMPTS_DIR_PATH,
    };
  }

  /** The folder holding `prompts.yml`, the parent of the content-file folder. */
  protected static getManifestDirPath({ global = false }: { global?: boolean } = {}): string {
    return global ? this.globalConfigDir : ROVODEV_DIR;
  }

  getName(): string {
    return this.name;
  }

  getDescription(): string {
    return this.description;
  }

  getBody(): string {
    return this.body;
  }

  validate(): ValidationResult {
    if (!this.name) {
      const { displayName } = this.constructor as typeof RovodevCommand;
      return {
        success: false,
        error: new Error(
          `${join(this.getRelativeDirPath(), this.getRelativeFilePath())}: ${displayName} saved-prompt name must not be empty`,
        ),
      };
    }
    return { success: true, error: null };
  }

  toRulesyncCommand(): RulesyncCommand {
    const rulesyncFrontmatter: RulesyncCommandFrontmatter = {
      targets: ["*"],
      description: this.description,
    };
    return new RulesyncCommand({
      outputRoot: ".", // RulesyncCommand outputRoot is always the project root directory
      frontmatter: rulesyncFrontmatter,
      body: this.body,
      relativeDirPath: RulesyncCommand.getSettablePaths().relativeDirPath,
      relativeFilePath: this.getRelativeFilePath(),
      validate: true,
    });
  }

  static fromRulesyncCommand({
    outputRoot = process.cwd(),
    rulesyncCommand,
    validate = true,
    global = false,
  }: ToolCommandFromRulesyncCommandParams): RovodevCommand {
    const rulesyncFrontmatter = rulesyncCommand.getFrontmatter();
    const relativeFilePath = rulesyncCommand.getRelativeFilePath();
    const name = basename(relativeFilePath, ".md");
    const paths = this.getSettablePaths({ global });

    return new this({
      outputRoot,
      name,
      description: rulesyncFrontmatter.description ?? "",
      body: rulesyncCommand.getBody(),
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath,
      validate,
      global,
    });
  }

  static isTargetedByRulesyncCommand(rulesyncCommand: RulesyncCommand): boolean {
    return this.isTargetedByRulesyncCommandDefault({
      rulesyncCommand,
      toolTarget: this.toolTarget,
    });
  }

  static async fromFile({
    outputRoot = process.cwd(),
    relativeFilePath,
    validate = true,
    global = false,
  }: ToolCommandFromFileParams): Promise<RovodevCommand> {
    const paths = this.getSettablePaths({ global });
    const filePath = join(outputRoot, paths.relativeDirPath, relativeFilePath);
    const body = (await readFileContent(filePath)).trim();
    const name = basename(relativeFilePath, ".md");
    const description = await lookupPromptDescription({
      manifestPath: join(
        outputRoot,
        this.getManifestDirPath({ global }),
        ROVODEV_PROMPTS_FILE_NAME,
      ),
      relativeFilePath,
      name,
    });

    return new this({
      outputRoot,
      name,
      description,
      body,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath,
      validate,
      global,
    });
  }

  static forDeletion({
    outputRoot = process.cwd(),
    relativeDirPath,
    relativeFilePath,
    global = false,
  }: ToolCommandForDeletionParams): RovodevCommand {
    return new this({
      outputRoot,
      name: basename(relativeFilePath, ".md"),
      description: "",
      body: "",
      relativeDirPath,
      relativeFilePath,
      validate: false,
      global,
    });
  }

  // Once the content files are gone, nothing tells a stale entry from one the
  // user wrote. So they stay until the manifest can be updated with them.
  static override async findIndexBlockingOrphanSweep({
    outputRoot,
    global,
    logger,
    existingFiles,
    generatedFiles,
  }: ToolCommandIndexBlockingOrphanSweepParams): Promise<string | undefined> {
    if (generatedFiles.length > 0 || existingFiles.length === 0) return undefined;

    const relativePath = join(this.getManifestDirPath({ global }), ROVODEV_PROMPTS_FILE_NAME);
    const targetPath = join(outputRoot, relativePath);
    // Not ours to update, so it holds nothing back; `afterOrphanSweep` warns.
    if ((await writeRefusalReason({ rootPath: outputRoot, targetPath })) !== null) return undefined;

    const manifestLabel = global
      ? posix.join("~", toPosixPath(relativePath))
      : toPosixPath(relativePath);
    try {
      const existing = parseExistingPromptsManifest({
        existingContent: await readFileContentOrNull(targetPath),
        displayName: this.displayName,
        manifestLabel,
        logger,
      });
      if (existing !== null) {
        const staleEntries = await findEntriesOfRemovedFiles({
          entries: existing.prompts,
          manifestDir: dirname(targetPath),
          manifestRelativeDir: dirname(relativePath),
          removedPaths: existingFiles.map((file) => file.getRelativePathFromCwd()),
        });
        if (staleEntries.size > 0) await access(targetPath, constants.W_OK);
        return undefined;
      }
    } catch (error) {
      logger.warn(
        `${this.displayName}: ${manifestLabel} cannot be read and written: ${formatError(error)}`,
      );
    }
    logger.warn(
      `${this.displayName}: not deleting ${existingFiles.length} prompt file(s) with no matching rulesync ` +
        `command, because their ${manifestLabel} entries cannot be removed with them. Fix ${manifestLabel} ` +
        `and run the command again.`,
    );
    return targetPath;
  }

  // With no commands left, generation emits no manifest. Reconcile it only
  // after deletion so a retained or unsuccessfully removed file stays indexed.
  static override async afterOrphanSweep({
    outputRoot,
    global,
    dryRun,
    logger,
    generatedFiles,
    removedPaths,
  }: ToolCommandAfterOrphanSweepParams): Promise<ToolCommandAfterOrphanSweepResult> {
    const unchanged: ToolCommandAfterOrphanSweepResult = { paths: [], keyOperations: [] };
    if (generatedFiles.length > 0 || removedPaths.length === 0) return unchanged;

    const dir = this.getManifestDirPath({ global });
    const relativePath = join(dir, ROVODEV_PROMPTS_FILE_NAME);
    const targetPath = join(outputRoot, relativePath);
    const write = { logger, rootPath: outputRoot, targetPath };
    if (await refusesWriteOutsideRoot(write)) return unchanged;

    const existingContent = await readFileContentOrNull(targetPath);
    if (existingContent === null) return unchanged;
    const manifestLabel = global
      ? posix.join("~", toPosixPath(relativePath))
      : toPosixPath(relativePath);
    const existing = parseExistingPromptsManifest({
      existingContent,
      displayName: this.displayName,
      manifestLabel,
      logger,
    });
    if (!Array.isArray(existing?.prompts)) return unchanged;

    const staleEntries = await findEntriesOfRemovedFiles({
      entries: existing.prompts,
      manifestDir: join(outputRoot, dir),
      manifestRelativeDir: dir,
      removedPaths: removedPaths.map(({ path }) => path),
    });
    if (staleEntries.size === 0) return unchanged;
    warnDroppedPrompts({
      droppedLabels: new Set([...staleEntries].map(formatDroppedPromptLabel)),
      displayName: this.displayName,
      manifestLabel,
      logger,
    });
    const prompts = existing.prompts.filter((entry: unknown) => !staleEntries.has(entry));

    const newContent = dump({ ...existing, prompts });
    await warnIfWriteFollowsLink(write);
    if (dryRun) {
      logger.info(`[DRY RUN] Would write: ${targetPath}`);
      recordPreviewWrite({ filePath: targetPath, content: newContent });
    } else {
      await writeFileContent(targetPath, newContent);
    }
    return describeAfterOrphanSweepWrite({ relativePath, existingContent, newContent });
  }

  /**
   * Rebuilds `.rovodev/prompts.yml` (project) / `~/.rovodev/prompts.yml`
   * (global; `~/.rovo/prompts.yml` for `rovo`) from every command generated in
   * this pass. Managed entries under `prompts/` are replaced (warning with the
   * names of any dropped entries); entries whose `content_file` is outside
   * `prompts/` (or omitted) are preserved unless a generated command shares
   * their name (in which case the generated entry wins with a warning); any
   * other top-level key is preserved. If an existing manifest cannot be
   * parsed, is not a YAML mapping, or has a non-list `prompts` key, it is left
   * unchanged with a warning, and its write counts as refused, so `--check`
   * does not call it up to date.
   */
  static async getAuxiliaryFiles({
    toolCommands,
    outputRoot = process.cwd(),
    global = false,
    forDeletion = false,
    logger,
  }: {
    toolCommands: ToolCommand[];
    outputRoot?: string;
    global?: boolean;
    forDeletion?: boolean;
    logger?: Logger;
  }): Promise<ToolFile[]> {
    if (forDeletion) {
      return [];
    }

    const rovodevCommands = toolCommands.filter(
      (command): command is RovodevCommand => command instanceof this,
    );
    if (rovodevCommands.length === 0) {
      return [];
    }

    const manifestDirPath = this.getManifestDirPath({ global });
    const manifestPath = join(outputRoot, manifestDirPath, ROVODEV_PROMPTS_FILE_NAME);
    const manifestLabel = global
      ? posix.join("~", manifestDirPath, ROVODEV_PROMPTS_FILE_NAME)
      : toPosixPath(join(manifestDirPath, ROVODEV_PROMPTS_FILE_NAME));
    const existingContent = await readFileContentOrNull(manifestPath);
    const existing = parseExistingPromptsManifest({
      existingContent,
      displayName: this.displayName,
      manifestLabel,
      logger,
    });
    if (existing === null) {
      return [
        new RovodevPromptsManifest({
          outputRoot,
          relativeDirPath: manifestDirPath,
          relativeFilePath: ROVODEV_PROMPTS_FILE_NAME,
          fileContent: existingContent ?? "",
          global,
          writeRefusal: "the prompts generated in this run are not indexed in it.",
        }),
      ];
    }

    const generatedPrompts = rovodevCommands
      .map((command) => ({
        name: command.getName(),
        description: command.getDescription(),
        content_file: toPosixPath(join("prompts", command.getRelativeFilePath())),
      }))
      .toSorted((a, b) => a.name.localeCompare(b.name));

    const prompts = Array.isArray(existing.prompts)
      ? reconcilePromptsEntries({
          existingPrompts: await Promise.all(
            existing.prompts.map((entry) =>
              relativizeContentFile({
                entry,
                manifestDir: join(outputRoot, manifestDirPath),
                generatedContentFiles: new Set(
                  generatedPrompts.map((prompt) => prompt.content_file),
                ),
              }),
            ),
          ),
          generatedPrompts,
          displayName: this.displayName,
          manifestLabel,
          logger,
        })
      : generatedPrompts;

    return [
      new RovodevPromptsManifest({
        outputRoot,
        relativeDirPath: manifestDirPath,
        relativeFilePath: ROVODEV_PROMPTS_FILE_NAME,
        fileContent: dump({ ...existing, prompts }),
        global,
      }),
    ];
  }
}

type GeneratedPromptEntry = {
  name: string;
  description: string;
  content_file: string;
};

function isInsidePromptsDir(contentFile: unknown): boolean {
  if (typeof contentFile !== "string" || contentFile.trim() === "") {
    return false;
  }
  const normalized = posix.normalize(toPosixPath(contentFile.trim()));
  return normalized.startsWith("prompts/") && normalized !== "prompts/";
}

function formatDroppedPromptLabel(entry: unknown): string {
  if (isRecord(entry)) {
    if (typeof entry.name === "string" && entry.name.trim() !== "") {
      return quoteValueForWarning(entry.name);
    }
    if (typeof entry.content_file === "string" && entry.content_file.trim() !== "") {
      return quoteValueForWarning(entry.content_file);
    }
  }
  return quoteValueForWarning(entry);
}

function parseExistingPromptsManifest({
  existingContent,
  displayName,
  manifestLabel,
  logger,
}: {
  existingContent: string | null;
  displayName: string;
  manifestLabel: string;
  logger?: Logger;
}): Record<string, unknown> | null {
  if (!existingContent) {
    return {};
  }

  let parsed: unknown;
  try {
    parsed = loadYaml(existingContent);
  } catch (error) {
    const reason = formatParseErrorSafely(error) ?? "invalid YAML";
    warnWithFallback(
      logger,
      `${displayName}: leaving ${manifestLabel} unchanged because it cannot be parsed (${reason}).`,
    );
    return null;
  }

  if (parsed === undefined || parsed === null) {
    return {};
  }

  // `isPlainObject` (not `isRecord`) rejects arrays, class instances, and
  // non-plain objects for prototype-pollution hardening before spreading.
  if (!isPlainObject(parsed)) {
    warnWithFallback(
      logger,
      `${displayName}: leaving ${manifestLabel} unchanged because its top-level value is not a YAML mapping.`,
    );
    return null;
  }

  if (parsed.prompts !== undefined && parsed.prompts !== null && !Array.isArray(parsed.prompts)) {
    warnWithFallback(
      logger,
      `${displayName}: leaving ${manifestLabel} unchanged because its "prompts" key is not a list.`,
    );
    return null;
  }

  return parsed;
}

function reconcilePromptsEntries({
  existingPrompts,
  generatedPrompts,
  displayName,
  manifestLabel,
  logger,
}: {
  existingPrompts: unknown[];
  generatedPrompts: GeneratedPromptEntry[];
  displayName: string;
  manifestLabel: string;
  logger?: Logger;
}): unknown[] {
  const generatedNames = new Set(generatedPrompts.map((prompt) => prompt.name));
  const generatedContentFiles = new Set(generatedPrompts.map((prompt) => prompt.content_file));
  const preserved: unknown[] = [];
  const droppedLabels = new Set<string>();
  const replacedLabels = new Set<string>();

  for (const entry of existingPrompts) {
    if (isRecord(entry) && isInsidePromptsDir(entry.content_file)) {
      const normalizedContentFile = posix.normalize(
        toPosixPath((entry.content_file as string).trim()),
      );
      const matchesGenerated =
        generatedContentFiles.has(normalizedContentFile) ||
        (typeof entry.name === "string" && generatedNames.has(entry.name));
      if (!matchesGenerated) {
        droppedLabels.add(formatDroppedPromptLabel(entry));
      } else if (
        !generatedPrompts.some(
          (prompt) => prompt.name === entry.name && prompt.content_file === normalizedContentFile,
        )
      ) {
        // Rulesync writes both together, so an entry that shares only one of
        // them was written or renamed by hand.
        replacedLabels.add(formatDroppedPromptLabel(entry));
      }
      continue;
    }

    if (isRecord(entry) && typeof entry.name === "string" && generatedNames.has(entry.name)) {
      replacedLabels.add(quoteValueForWarning(entry.name));
      continue;
    }

    preserved.push(entry);
  }

  if (replacedLabels.size > 0) {
    const noun = replacedLabels.size === 1 ? "entry" : "entries";
    warnWithFallback(
      logger,
      `${displayName}: replacing hand-written ${manifestLabel} ${noun} with generated command(s) of the same name or content_file: ${[...replacedLabels].join(", ")}.`,
    );
  }

  warnDroppedPrompts({ droppedLabels, displayName, manifestLabel, logger });

  return [...generatedPrompts, ...preserved];
}

function warnDroppedPrompts({
  droppedLabels,
  displayName,
  manifestLabel,
  logger,
}: {
  droppedLabels: ReadonlySet<string>;
  displayName: string;
  manifestLabel: string;
  logger?: Logger;
}): void {
  if (droppedLabels.size === 0) return;
  const noun = droppedLabels.size === 1 ? "entry" : "entries";
  warnWithFallback(
    logger,
    `${displayName}: dropped ${droppedLabels.size} ${manifestLabel} ${noun} under prompts/ with no matching rulesync command: ${[...droppedLabels].join(", ")}.`,
  );
}

/**
 * The `prompts` entries whose content file is one of `removedPaths` (relative
 * to the output root, like `manifestRelativeDir`), whichever way they spell it.
 */
async function findEntriesOfRemovedFiles({
  entries,
  manifestDir,
  manifestRelativeDir,
  removedPaths,
}: {
  entries: unknown;
  manifestDir: string;
  manifestRelativeDir: string;
  removedPaths: readonly string[];
}): Promise<Set<unknown>> {
  if (!Array.isArray(entries)) return new Set();
  const removedContentFiles = new Set(
    removedPaths.map((path) => posix.relative(toPosixPath(manifestRelativeDir), toPosixPath(path))),
  );
  const matches = await Promise.all(
    entries.map(async (entry: unknown) => {
      const relativized = await relativizeContentFile({
        entry,
        manifestDir,
        generatedContentFiles: removedContentFiles,
      });
      return (
        isRecord(relativized) &&
        typeof relativized.content_file === "string" &&
        removedContentFiles.has(posix.normalize(toPosixPath(relativized.content_file.trim())))
      );
    }),
  );
  return new Set(entries.filter((_, index) => matches[index]));
}

/**
 * The `prompts` entry shape read back from `content_file`, matched against
 * either the resolved path (relative to `prompts.yml`, i.e. its own folder)
 * or the entry `name`, to recover the `description` that isn't
 * stored in the content file itself.
 */
async function lookupPromptDescription({
  manifestPath,
  relativeFilePath,
  name,
}: {
  manifestPath: string;
  relativeFilePath: string;
  name: string;
}): Promise<string> {
  const manifestContent = await readFileContentOrNull(manifestPath);
  if (!manifestContent) {
    return "";
  }

  let parsed: unknown;
  try {
    parsed = loadYaml(manifestContent);
  } catch {
    return "";
  }

  if (!isPlainObject(parsed) || !Array.isArray(parsed.prompts)) {
    return "";
  }

  const expectedContentFile = toPosixPath(join("prompts", relativeFilePath));
  const entry = parsed.prompts.find(
    (candidate: unknown) =>
      isRecord(candidate) &&
      (candidate.content_file === expectedContentFile || candidate.name === name),
  );

  return isRecord(entry) && typeof entry.description === "string" ? entry.description : "";
}

/**
 * The shared `.rovodev/prompts.yml` manifest that indexes every saved prompt.
 * Never deleted by orphan cleanup: it is regenerated (not individually
 * discovered) alongside the per-prompt content files it references.
 */
class RovodevPromptsManifest extends ToolFile {
  private readonly writeRefusal: string | undefined;

  constructor({ writeRefusal, ...params }: AiFileParams & { writeRefusal?: string }) {
    super(params);
    this.writeRefusal = writeRefusal;
  }

  override describeWriteRefusal(): string | undefined {
    return this.writeRefusal;
  }

  override isDeletable(): boolean {
    return false;
  }

  validate(): ValidationResult {
    return { success: true, error: null };
  }
}
