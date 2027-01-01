import { basename, join } from "node:path";

import {
  CODEXCLI_OPENAI_YAML_RELATIVE_PATH,
  CODEXCLI_PROMPTS_DIR_PATH,
  CODEXCLI_SKILLS_DIR_PATH,
} from "../../constants/codexcli-paths.js";
import { SKILL_FILE_NAME } from "../../constants/general.js";
import type { AiFile } from "../../types/ai-file.js";
import type { FlattenedCommandNaming } from "../../types/features.js";
import type { ToolFile } from "../../types/tool-file.js";
import type { ToolTarget } from "../../types/tool-targets.js";
import { fileContentsEquivalent } from "../../utils/content-equivalence.js";
import { quoteForLog, stripControlCharacters } from "../../utils/control-characters.js";
import { readFileContentOrNull, toPosixPath } from "../../utils/file.js";
import { stringifyFrontmatter } from "../../utils/frontmatter.js";
import type { Logger } from "../../utils/logger.js";
import * as v from "../../utils/valibot.js";
import {
  isCommandEmittedByAntigravity,
  rulesyncSkillTakesPrecedence,
} from "./antigravity-command-skill-name.js";
import {
  codexcliCommandSidecarContent,
  codexcliCommandSkillDirWriteBlockReason,
  listOrphanCodexcliCommandSkillDirs,
  removeEmptiedCommandSkillDir,
} from "./codexcli-command-skill-ownership.js";
import { commandSlug } from "./command-skill-ownership.js";
import { FrontmatterMarkdownToolCommand } from "./frontmatter-markdown-command.js";
import type { RulesyncCommand, RulesyncCommandFrontmatter } from "./rulesync-command.js";
import type {
  ToolCommand,
  ToolCommandAfterOrphanSweepParams,
  ToolCommandAfterOrphanSweepResult,
  ToolCommandFromRulesyncCommandParams,
  ToolCommandSettablePaths,
} from "./tool-command.js";
import { isCommandEmittedByZed } from "./zed-command-skill-name.js";

/** Codex refuses to load a skill whose name is longer. */
const CODEXCLI_SKILL_NAME_MAX_LENGTH = 64;

// looseObject preserves unknown keys during parsing so every key of an old
// custom prompt survives an import.
const CodexcliCommandFrontmatterSchema = v.looseObject({
  description: v.optional(v.string()),
  "argument-hint": v.optional(v.string()),
});

export type CodexcliCommandFrontmatter = v.InferOutput<typeof CodexcliCommandFrontmatterSchema>;

/**
 * Represents a Codex CLI command, emitted as a user-invoked skill.
 *
 * Codex CLI removed custom prompts (`~/.codex/prompts/*.md`) in rust-v0.118.0
 * (https://github.com/openai/codex/pull/16115); skills are the documented
 * replacement. Each rulesync command is therefore emitted as
 * `.agents/skills/<slug>/SKILL.md` (project) or
 * `~/.agents/skills/<slug>/SKILL.md` (global), with an `agents/openai.yaml`
 * whose `policy.allow_implicit_invocation: false` leaves the skill out of the
 * model's catalog, so it runs only when the user invokes it (`$<slug>`).
 *
 * `.agents/skills/` is the shared Agent Skills root, so:
 * - a rulesync skill written to the same directory takes precedence, and a
 *   skill rulesync did not generate from a command is never overwritten;
 * - the skills feature of every target sharing the tree leaves the directory
 *   alone while the command exists (`isCodexcliCommandSkillDir`), and once it
 *   is gone the `--delete` sweep of this feature removes the generated files
 *   (see {@link CodexcliCommand.loadOrphanSkillFiles});
 * - `SKILL.md` also carries `disable-model-invocation: true` for the other
 *   tools reading it, which makes it the same file `ZedCommand` writes.
 *
 * {@link CodexcliCommand.getSettablePaths} still returns the legacy prompts
 * directory in global scope, so `rulesync import --global` keeps reading old
 * prompts and `generate --global --delete` can remove the ones an earlier
 * rulesync generated (see {@link CodexcliCommand.selectDeletableFiles}).
 *
 * @see https://learn.chatgpt.com/docs/build-skills
 */
export class CodexcliCommand extends FrontmatterMarkdownToolCommand<CodexcliCommandFrontmatter> {
  static getSettablePaths({ global = false }: { global?: boolean } = {}): ToolCommandSettablePaths {
    // The project scope is never scanned (see `skipProjectToolFileScan`): it is
    // the skills tree commands are emitted into.
    return { relativeDirPath: global ? CODEXCLI_PROMPTS_DIR_PATH : CODEXCLI_SKILLS_DIR_PATH };
  }

  protected static override getToolTarget(): ToolTarget {
    return "codexcli";
  }

  protected static override getFrontmatterSchema() {
    return CodexcliCommandFrontmatterSchema;
  }

  protected static override stringifyFileContent({
    body,
    frontmatter,
  }: {
    body: string;
    frontmatter: Record<string, unknown>;
  }): string {
    // A legacy prompt without metadata is a plain Markdown body.
    const hasFrontmatter = Object.keys(frontmatter ?? {}).length > 0;
    return hasFrontmatter ? stringifyFrontmatter(body, frontmatter) : body;
  }

  protected static override getDeletionFrontmatter(): CodexcliCommandFrontmatter {
    return {};
  }

  /**
   * The command's `SKILL.md`; its `agents/openai.yaml` comes from
   * {@link CodexcliCommand.getAuxiliaryFiles}. In a run where an Antigravity
   * target writes the same command to the same `SKILL.md`, the
   * `agents/openai.yaml` alone: Antigravity keeps the file, so the output does
   * not depend on target order.
   */
  static override fromRulesyncCommand({
    outputRoot = process.cwd(),
    rulesyncCommand,
    validate = true,
    global = false,
    logger,
    runToolTargets = [],
  }: ToolCommandFromRulesyncCommandParams): CodexcliCommand {
    const slug = commandSlug(rulesyncCommand.getRelativeFilePath());

    const droppedKeys = Object.keys(rulesyncCommand.getFrontmatter().codexcli ?? {});
    if (droppedKeys.length > 0) {
      logger?.warn(
        `Codex CLI command ${quoteForLog(slug)} is emitted as a skill, which has no ` +
          `${droppedKeys.map((key) => `'${stripControlCharacters(key)}'`).join(", ")} field; ` +
          "dropped from the 'codexcli' section.",
      );
    }

    if (
      !global &&
      isCommandEmittedByAntigravity({ rulesyncCommand, skillName: slug, runToolTargets })
    ) {
      return this.sidecarForSkillDir({
        outputRoot,
        relativeDirPath: join(CODEXCLI_SKILLS_DIR_PATH, slug),
      });
    }

    return new this({
      outputRoot,
      // Codex refuses to load a skill with a blank description.
      frontmatter: {
        name: slug,
        description: rulesyncCommand.getFrontmatter().description?.trim() || `${slug} command`,
        "disable-model-invocation": true,
      },
      body: rulesyncCommand.getBody().trim(),
      relativeDirPath: join(CODEXCLI_SKILLS_DIR_PATH, slug),
      relativeFilePath: SKILL_FILE_NAME,
      validate,
    });
  }

  /**
   * The `agents/openai.yaml` of an emitted skill directory. Codex reads the
   * invocation policy only from it, not from the `SKILL.md` frontmatter.
   */
  private static sidecarForSkillDir({
    outputRoot,
    relativeDirPath,
  }: {
    outputRoot: string;
    relativeDirPath: string;
  }): CodexcliCommand {
    return new this({
      outputRoot,
      frontmatter: {},
      body: codexcliCommandSidecarContent(basename(relativeDirPath)),
      relativeDirPath,
      relativeFilePath: CODEXCLI_OPENAI_YAML_RELATIVE_PATH,
    });
  }

  static override async getAuxiliaryFiles({
    toolCommands,
    forDeletion = false,
  }: {
    toolCommands: ToolCommand[];
    forDeletion?: boolean;
  }): Promise<ToolFile[]> {
    if (forDeletion) {
      return [];
    }
    return toolCommands
      .filter((command) => command.getRelativeFilePath() === SKILL_FILE_NAME)
      .map((command) =>
        this.sidecarForSkillDir({
          outputRoot: command.getOutputRoot(),
          relativeDirPath: command.getRelativeDirPath(),
        }),
      );
  }

  /**
   * The emitted `.agents/skills/<slug>/` directory, so a skills target sharing
   * that tree does not sweep it as an orphan skill in the same run.
   */
  override getClaimedDirPaths(): string[] {
    return this.relativeDirPath === CODEXCLI_PROMPTS_DIR_PATH
      ? []
      : [join(this.outputRoot, this.relativeDirPath)];
  }

  /**
   * A command is not emitted when Codex would refuse to load its skill, when a
   * rulesync skill of the same name is written to the same directory, or when
   * that directory holds something rulesync did not generate from a command
   * (see {@link codexcliCommandSkillDirWriteBlockReason}).
   */
  static async getWriteBlockReason({
    rulesyncCommand,
    global,
    inputRoots,
    outputRoot,
    runToolTargets = [],
  }: {
    rulesyncCommand: RulesyncCommand;
    global: boolean;
    inputRoots: readonly string[];
    outputRoot: string;
    runToolTargets?: readonly ToolTarget[];
  }): Promise<string | null> {
    const slug = commandSlug(rulesyncCommand.getRelativeFilePath());
    if ([...slug].length > CODEXCLI_SKILL_NAME_MAX_LENGTH) {
      return (
        "Codex CLI loads a command only as a skill and does not load a skill whose name is " +
        `longer than ${CODEXCLI_SKILL_NAME_MAX_LENGTH} characters. Rename the command file to ` +
        "keep it for Codex CLI"
      );
    }

    if (
      await rulesyncSkillTakesPrecedence({
        inputRoots,
        dirName: slug,
        skillsRelativeDirPath: CODEXCLI_SKILLS_DIR_PATH,
        global,
      })
    ) {
      return "a rulesync skill with the same name targets the same skill directory and takes precedence; rename one of them to keep both";
    }

    return await codexcliCommandSkillDirWriteBlockReason({
      outputRoot,
      slug,
      skillFileContent: this.fromRulesyncCommand({ outputRoot, rulesyncCommand }).getFileContent(),
      writtenByOtherTarget:
        isCommandEmittedByZed({ rulesyncCommand, skillName: slug, runToolTargets }) ||
        (!global &&
          isCommandEmittedByAntigravity({ rulesyncCommand, skillName: slug, runToolTargets })),
    });
  }

  /**
   * The files in `~/.codex/prompts/` the `--delete` sweep may remove. Codex CLI
   * no longer reads that directory and a prompt rulesync generated carries no
   * mark, so only a prompt that still holds exactly what an earlier rulesync
   * wrote for a command of this run is taken: its content is in the command.
   * Every other prompt may be the user's own and is left in place.
   */
  static async selectDeletableFiles({
    toolCommands,
    rulesyncCommands,
    outputRoot,
    logger,
  }: {
    toolCommands: ToolCommand[];
    rulesyncCommands: readonly RulesyncCommand[];
    outputRoot: string;
    logger?: Logger;
  }): Promise<ToolCommand[]> {
    const generatedPrompts = new Map(
      rulesyncCommands.map((command) => [
        command.getRelativeFilePath(),
        this.toLegacyPromptContent(command),
      ]),
    );
    const deletable: ToolCommand[] = [];
    for (const toolCommand of toolCommands) {
      const filePath = toolCommand.getFilePath();
      const expected = generatedPrompts.get(toolCommand.getRelativeFilePath());
      const existing = expected === undefined ? null : await readFileContentOrNull(filePath);
      if (
        expected !== undefined &&
        existing !== null &&
        fileContentsEquivalent({ filePath, expected, existing })
      ) {
        deletable.push(toolCommand);
      }
    }
    const keptCount = toolCommands.length - deletable.length;
    if (keptCount > 0) {
      logger?.info(
        `Kept ${keptCount} file(s) in ${quoteForLog(join(outputRoot, CODEXCLI_PROMPTS_DIR_PATH))}: ` +
          "rulesync cannot tell whether it generated them or you wrote them. Codex CLI 0.118.0 " +
          "and later does not read this directory; remove them by hand if you no longer need them.",
      );
    }
    return deletable;
  }

  /**
   * The files of the skill directories removed commands left behind (see
   * {@link listOrphanCodexcliCommandSkillDirs}), so the commands feature cleans
   * up on its own: the skills sweep would also take hand-installed skills.
   */
  static async loadOrphanSkillFiles({
    outputRoot,
    inputRoots,
    global,
    flattenedCommandNaming,
  }: {
    outputRoot: string;
    inputRoots: readonly string[];
    global: boolean;
    flattenedCommandNaming: FlattenedCommandNaming;
  }): Promise<ToolCommand[]> {
    const dirNames = await listOrphanCodexcliCommandSkillDirs({
      outputRoot,
      inputRoots,
      global,
      flattenedCommandNaming,
    });
    return dirNames.flatMap((dirName) =>
      // The marked file last: if a run stops in between, the next one still
      // recognizes the directory.
      [SKILL_FILE_NAME, CODEXCLI_OPENAI_YAML_RELATIVE_PATH].map((relativeFilePath) =>
        this.forDeletion({
          outputRoot,
          relativeDirPath: join(CODEXCLI_SKILLS_DIR_PATH, dirName),
          relativeFilePath,
        }),
      ),
    );
  }

  /**
   * `files` without those of a skill directory another target of the run
   * claims a part of: removing only the rest would leave a skill there without
   * its invocation policy.
   */
  static rejectPartlyClaimedDirs(files: AiFile[]): AiFile[] {
    const isSkillFile = (file: AiFile) => file.getRelativeDirPath() !== CODEXCLI_PROMPTS_DIR_PATH;
    const countByDir = new Map<string, number>();
    for (const file of files.filter(isSkillFile)) {
      const dirPath = file.getRelativeDirPath();
      countByDir.set(dirPath, (countByDir.get(dirPath) ?? 0) + 1);
    }
    return files.filter(
      (file) => !isSkillFile(file) || countByDir.get(file.getRelativeDirPath()) === 2,
    );
  }

  static override async afterOrphanSweep({
    dryRun,
    existingFiles,
    removedPaths,
  }: ToolCommandAfterOrphanSweepParams): Promise<ToolCommandAfterOrphanSweepResult> {
    const removed = new Set(removedPaths.map(({ path }) => toPosixPath(path)));
    for (const file of existingFiles) {
      if (
        file.getRelativeFilePath() === CODEXCLI_OPENAI_YAML_RELATIVE_PATH &&
        removed.has(toPosixPath(file.getRelativePathFromCwd()))
      ) {
        await removeEmptiedCommandSkillDir({
          skillDirPath: join(file.getOutputRoot(), file.getRelativeDirPath()),
          dryRun,
        });
      }
    }
    return { paths: [], keyOperations: [] };
  }

  /** The `~/.codex/prompts/<name>.md` content rulesync v55 and earlier wrote. */
  private static toLegacyPromptContent(rulesyncCommand: RulesyncCommand): string {
    const { description, codexcli } = rulesyncCommand.getFrontmatter();
    return this.stringifyFileContent({
      body: rulesyncCommand.getBody(),
      frontmatter: { ...(description !== undefined && { description }), ...codexcli },
    });
  }

  protected override toRulesyncFrontmatter(): RulesyncCommandFrontmatter {
    const { description, ...restFields } = this.frontmatter;

    return {
      targets: ["*"],
      ...(description !== undefined && { description }),
      // Preserve Codex-specific fields (e.g. argument-hint) in the codexcli section.
      ...(Object.keys(restFields).length > 0 && { codexcli: restFields }),
    };
  }
}
