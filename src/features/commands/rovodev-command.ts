import { basename, join } from "node:path";

import { dump } from "js-yaml";

import {
  ROVODEV_DIR,
  ROVODEV_PROMPTS_DIR_PATH,
  ROVODEV_PROMPTS_FILE_NAME,
} from "../../constants/rovodev-paths.js";
import { AiFileParams, ValidationResult } from "../../types/ai-file.js";
import { ToolFile } from "../../types/tool-file.js";
import type { ToolTarget } from "../../types/tool-targets.js";
import { readFileContent, readFileContentOrNull, toPosixPath } from "../../utils/file.js";
import { isPlainObject, isRecord } from "../../utils/type-guards.js";
import { loadYaml } from "../../utils/yaml.js";
import { RulesyncCommand, RulesyncCommandFrontmatter } from "./rulesync-command.js";
import {
  ToolCommand,
  ToolCommandForDeletionParams,
  ToolCommandFromFileParams,
  ToolCommandFromRulesyncCommandParams,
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

  /**
   * Rebuilds `.rovodev/prompts.yml` (project) / `~/.rovodev/prompts.yml`
   * (global; `~/.rovo/prompts.yml` for `rovo`) from every command generated in
   * this pass. The `prompts` array is fully replaced with the current set of
   * rulesync-managed prompts (mirrors `RovodevMcp` fully replacing
   * `mcpServers`); any other top-level key in an existing manifest is preserved.
   */
  static async getAuxiliaryFiles({
    toolCommands,
    outputRoot = process.cwd(),
    global = false,
  }: {
    toolCommands: ToolCommand[];
    outputRoot?: string;
    global?: boolean;
  }): Promise<ToolFile[]> {
    const rovodevCommands = toolCommands.filter(
      (command): command is RovodevCommand => command instanceof this,
    );
    if (rovodevCommands.length === 0) {
      return [];
    }

    const manifestDirPath = this.getManifestDirPath({ global });
    const manifestPath = join(outputRoot, manifestDirPath, ROVODEV_PROMPTS_FILE_NAME);
    const existingContent = await readFileContentOrNull(manifestPath);
    let existing: Record<string, unknown> = {};
    if (existingContent) {
      try {
        const parsed = loadYaml(existingContent);
        // `isPlainObject` (not `isRecord`) rejects class instances / non-plain
        // objects for prototype-pollution hardening before this gets spread
        // into a new object below, mirroring rovodev-mcp.ts's convention.
        if (isPlainObject(parsed)) {
          existing = parsed;
        }
      } catch {
        // The existing manifest is not valid YAML; start fresh rather than
        // throwing, consistent with how a corrupt file is handled elsewhere.
      }
    }

    const prompts = rovodevCommands
      .map((command) => ({
        name: command.getName(),
        description: command.getDescription(),
        content_file: toPosixPath(join("prompts", command.getRelativeFilePath())),
      }))
      .toSorted((a, b) => a.name.localeCompare(b.name));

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
  override isDeletable(): boolean {
    return false;
  }

  validate(): ValidationResult {
    return { success: true, error: null };
  }
}
