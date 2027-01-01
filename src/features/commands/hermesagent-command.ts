import { basename, join } from "node:path";

import {
  HERMESAGENT_CONFIG_FILE_PATH,
  HERMESAGENT_GLOBAL_DIR,
  HERMESAGENT_RULESYNC_COMMANDS_DIR_PATH,
  HERMESAGENT_RULESYNC_COMMANDS_PLUGIN_DIR_PATH,
  HERMESAGENT_RULESYNC_COMMANDS_PLUGIN_INIT_PATH,
  HERMESAGENT_RULESYNC_COMMANDS_PLUGIN_MANIFEST_PATH,
  HERMESAGENT_RULESYNC_COMMANDS_PLUGIN_OWNERSHIP_PATH,
} from "../../constants/hermesagent-paths.js";
import {
  RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
  SKILLS_FEATURE_SUBDIR,
} from "../../constants/rulesync-paths.js";
import type { SharedWritePath } from "../../lib/shared-file-derive.js";
import { ValidationResult } from "../../types/ai-file.js";
import { refusesWriteOutsideRoot, warnIfWriteFollowsLink } from "../../types/feature-processor.js";
import { ToolFile } from "../../types/tool-file.js";
import { caseFoldIdentity } from "../../utils/case-fold-identity.js";
import {
  readFileContent,
  readFileContentOrNull,
  toPosixPath,
  writeFileContent,
} from "../../utils/file.js";
import {
  getHermesagentRelativeDirPath,
  getHermesagentRelativeFilePath,
  getHermesagentRulesyncOutputRoot,
  getHermesagentSharedConfigWritePaths,
} from "../../utils/hermesagent.js";
import { blankBom } from "../../utils/jsonc.js";
import { getPreviewWrite, recordPreviewWrite } from "../../utils/preview-write-overlay.js";
import * as v from "../../utils/valibot.js";
import {
  getHermesPluginDisabledConfigContent,
  getHermesPluginEnabledConfigContent,
  getHermesQueueUserMessagePython,
  hermesSlashName,
} from "../shared/hermes-plugin-commands.js";
import { HermesagentSkill } from "../skills/hermesagent-skill.js";
import { RulesyncSkill } from "../skills/rulesync-skill.js";
import { listSkillDirNames } from "../skills/skills-utils.js";
import { RulesyncCommand } from "./rulesync-command.js";
import {
  describeAfterOrphanSweepWrite,
  ToolCommand,
  type ToolCommandAfterOrphanSweepParams,
  type ToolCommandAfterOrphanSweepResult,
  type ToolCommandForDeletionParams,
  type ToolCommandFromFileParams,
  type ToolCommandFromRulesyncCommandParams,
} from "./tool-command.js";

const HermesCommandSpecSchema = v.object({
  slug: v.string(),
  description: v.string(),
  prompt: v.string(),
});

type HermesCommandSpec = v.InferOutput<typeof HermesCommandSpecSchema>;

function getPluginManifestContent(): string {
  return [
    "name: rulesync-commands",
    'version: "1.0.0"',
    "description: Exposes RuleSync commands as Hermes native slash commands.",
    "",
  ].join("\n");
}

function getPluginInitContent(): string {
  return `"""RuleSync-generated Hermes slash commands."""

import json
from pathlib import Path


COMMANDS_DIR = Path(__file__).resolve().parents[2] / "rulesync" / "commands"


def _load_commands():
    if not COMMANDS_DIR.exists():
        return []

    commands = []
    for path in sorted(COMMANDS_DIR.glob("*.json")):
        try:
            command = json.loads(path.read_text(encoding="utf-8"))
        except Exception:
            continue
        if isinstance(command, dict):
            commands.append(command)
    return commands


${getHermesQueueUserMessagePython({ pluginName: "rulesync-commands" })}

def _register_command(ctx, command):
    slug = command.get("slug")
    if not slug:
        return

    description = command.get("description") or f"Run the {slug} RuleSync command."
    prompt = command.get("prompt") or ""

    def handler(args=None, **kwargs):
        raw_args = ""
        if isinstance(args, dict):
            raw_args = args.get("args") or args.get("context") or args.get("prompt") or ""
        elif args is not None:
            raw_args = str(args)

        parts = [prompt] if prompt else []
        if raw_args:
            parts.append(f"User arguments:\\n{raw_args}")

        # A slash command runs outside any agent turn, so calling delegate_task
        # here fails with "delegate_task requires a parent agent context".
        # Queue the command prompt as the session's next user message instead.
        label = f"the /{slug} command"
        error = _queue_user_message(ctx, "\\n\\n".join(parts) or description, kwargs, label)
        return error or f"Queued {label}."

    ctx.register_command(slug, handler, description)


def register(ctx):
    for command in _load_commands():
        _register_command(ctx, command)
`;
}

function getEnabledPluginConfigContent({
  currentContent,
  global,
}: {
  currentContent: string;
  global: boolean;
}): string {
  return getHermesPluginEnabledConfigContent({
    currentContent,
    global,
    feature: "commands",
    pluginName: "rulesync-commands",
  });
}

function getDisabledHermesCommandsPluginConfigContent({
  currentContent,
  global,
}: {
  currentContent: string;
  global: boolean;
}): string {
  return getHermesPluginDisabledConfigContent({
    currentContent,
    global,
    feature: "commands",
    pluginName: "rulesync-commands",
  });
}

class HermesagentCommandAuxiliaryFile extends ToolFile {
  validate(): ValidationResult {
    return { success: true, error: null };
  }

  /**
   * Whether this auxiliary file is the one at `relativeFilePath`, comparing
   * against the scope-resolved location of that canonical `.hermes/...` path.
   */
  private matchesPath(relativeFilePath: string): boolean {
    return (
      this.getRelativePathFromCwd() ===
      toPosixPath(getHermesagentRelativeFilePath({ global: this.global, relativeFilePath }))
    );
  }

  shouldMergeExistingFileContent(): boolean {
    return this.matchesPath(HERMESAGENT_CONFIG_FILE_PATH);
  }

  setFileContent(newFileContent: string): void {
    if (this.matchesPath(HERMESAGENT_CONFIG_FILE_PATH)) {
      super.setFileContent(
        getEnabledPluginConfigContent({ currentContent: newFileContent, global: this.global }),
      );
      return;
    }
    super.setFileContent(newFileContent);
  }

  getFileContent(): string {
    if (this.matchesPath(HERMESAGENT_RULESYNC_COMMANDS_PLUGIN_MANIFEST_PATH)) {
      return getPluginManifestContent();
    }
    if (this.matchesPath(HERMESAGENT_RULESYNC_COMMANDS_PLUGIN_INIT_PATH)) {
      return getPluginInitContent();
    }
    if (this.matchesPath(HERMESAGENT_CONFIG_FILE_PATH)) {
      return getEnabledPluginConfigContent({
        currentContent: super.getFileContent(),
        global: this.global,
      });
    }
    return super.getFileContent();
  }
}

export class HermesagentCommand extends ToolCommand {
  static override isTargetedByRulesyncCommand(rulesyncCommand: RulesyncCommand): boolean {
    return this.isTargetedByRulesyncCommandDefault({ rulesyncCommand, toolTarget: "hermesagent" });
  }

  static getSettablePaths({ global = false }: { global?: boolean } = {}): {
    relativeDirPath: string;
  } {
    return {
      relativeDirPath: getHermesagentRelativeDirPath({
        global,
        relativeDirPath: HERMESAGENT_RULESYNC_COMMANDS_DIR_PATH,
      }),
    };
  }

  /**
   * `config.yaml` under every spelling the global profile root can take.
   * @see getHermesagentSharedConfigWritePaths
   */
  static getExtraSharedWritePaths(): SharedWritePath[] {
    return getHermesagentSharedConfigWritePaths();
  }

  static async validateRulesyncCommands({
    inputRoots,
    rulesyncCommands,
  }: {
    inputRoots: readonly string[];
    rulesyncCommands: RulesyncCommand[];
  }): Promise<void> {
    const commandSlugs = new Set<string>();
    const commandOrigins = new Map<string, string>();
    for (const command of rulesyncCommands.filter((candidate) =>
      this.isTargetedByRulesyncCommand(candidate),
    )) {
      const origin = command.getRelativeFilePath();
      const slug = hermesSlashName(basename(origin, ".md"));
      if (!slug) {
        throw new Error(`Hermes command "${origin}" does not produce a valid slash name.`);
      }
      const firstOrigin = commandOrigins.get(slug);
      if (firstOrigin && firstOrigin !== origin) {
        throw new Error(
          `Hermes command slash-name collision: "${firstOrigin}" and "${origin}" both normalize to "${slug}".`,
        );
      }
      commandOrigins.set(slug, origin);
      commandSlugs.add(slug);
    }
    // Skills from any input root can collide with commands. Track the origin
    // root of each skill so a same-named skill in a later root shadows the
    // earlier one (matching the overlay semantics used by the skills processor).
    const skillsByName = new Map<
      string,
      { rulesyncSkill: RulesyncSkill; dirName: string; rootPath: string }
    >();
    for (const rootPath of inputRoots) {
      const skillsRoot = join(rootPath, SKILLS_FEATURE_SUBDIR);
      // Read rather than globbed: a glob for a nested `SKILL.md` builds a
      // two-segment directory name that no `AiDir` accepts, and it spells a
      // name holding a backslash as two segments as well, so a repository
      // holding either used to fail the whole run here.
      const dirNames = await listSkillDirNames(skillsRoot);
      // Roots stay sequential so a later root still shadows an earlier one, but
      // the skills inside one root are independent and load concurrently.
      const loaded = await Promise.all(
        dirNames.map(async (dirName) => {
          const rulesyncSkill = await RulesyncSkill.fromDir({
            outputRoot: rootPath,
            relativeDirPath: SKILLS_FEATURE_SUBDIR,
            dirName,
          });
          return { rulesyncSkill, dirName, rootPath };
        }),
      );
      for (const entry of loaded) {
        // Key on the case-folded name so shadowing matches what the skills
        // processor actually does across roots; a case-only variant in a later
        // root replaces the earlier skill instead of being counted twice.
        skillsByName.set(caseFoldIdentity(entry.dirName), entry);
      }
    }
    const collisions = [...skillsByName.values()]
      .map(({ rulesyncSkill }) => rulesyncSkill)
      .filter((skill) => HermesagentSkill.isTargetedByRulesyncSkill(skill))
      .map((skill) => hermesSlashName(skill.getFrontmatter().name))
      .filter((slug) => commandSlugs.has(slug));
    if (collisions.length > 0) {
      throw new Error(
        `Hermes command and skill slash-name collision: ${[...new Set(collisions)].toSorted().join(", ")}`,
      );
    }
  }

  static async getAuxiliaryFiles({
    toolCommands,
    outputRoot,
    global = false,
    forDeletion = false,
  }: {
    toolCommands: ToolCommand[];
    outputRoot?: string;
    global?: boolean;
    forDeletion?: boolean;
  }): Promise<ToolFile[]> {
    if (toolCommands.length === 0 && !forDeletion) return [];
    const pluginDirPath = getHermesagentRelativeDirPath({
      global,
      relativeDirPath: HERMESAGENT_RULESYNC_COMMANDS_PLUGIN_DIR_PATH,
    });
    const pluginFiles: ToolFile[] = [
      new HermesagentCommandAuxiliaryFile({
        outputRoot,
        relativeDirPath: pluginDirPath,
        relativeFilePath: basename(HERMESAGENT_RULESYNC_COMMANDS_PLUGIN_MANIFEST_PATH),
        fileContent: "",
        global,
      }),
      new HermesagentCommandAuxiliaryFile({
        outputRoot,
        relativeDirPath: pluginDirPath,
        relativeFilePath: basename(HERMESAGENT_RULESYNC_COMMANDS_PLUGIN_OWNERSHIP_PATH),
        fileContent: "Generated and owned by RuleSync.\n",
        global,
      }),
      new HermesagentCommandAuxiliaryFile({
        outputRoot,
        relativeDirPath: pluginDirPath,
        relativeFilePath: basename(HERMESAGENT_RULESYNC_COMMANDS_PLUGIN_INIT_PATH),
        fileContent: "",
        global,
      }),
    ];
    // Project scope has no `config.yaml` of its own: the project plugin is
    // enabled in the resolved Hermes profile by the shared project-plugin
    // activation step, as the subagents and ignore plugins are.
    if (forDeletion || !global) return pluginFiles;
    return [
      ...pluginFiles,
      new HermesagentCommandAuxiliaryFile({
        outputRoot,
        relativeDirPath: getHermesagentRelativeDirPath({
          global,
          relativeDirPath: HERMESAGENT_GLOBAL_DIR,
        }),
        relativeFilePath: basename(HERMESAGENT_CONFIG_FILE_PATH),
        fileContent: "",
        global,
      }),
    ];
  }

  static async canDeleteAuxiliaryFiles({
    outputRoot,
    global = false,
  }: {
    outputRoot: string;
    global?: boolean;
  }): Promise<boolean> {
    const marker = await readFileContentOrNull(
      join(
        outputRoot,
        getHermesagentRelativeFilePath({
          global,
          relativeFilePath: HERMESAGENT_RULESYNC_COMMANDS_PLUGIN_OWNERSHIP_PATH,
        }),
      ),
    );
    return marker === "Generated and owned by RuleSync.\n";
  }

  /**
   * Disable the commands plugin in the Hermes config once the sweep removed
   * its ownership marker, so the plugin is not left enabled without the files
   * rulesync generated for it.
   */
  static override async afterOrphanSweep({
    outputRoot,
    global,
    dryRun,
    logger,
    existingFiles,
    removedPaths,
  }: ToolCommandAfterOrphanSweepParams): Promise<ToolCommandAfterOrphanSweepResult> {
    // The project plugin's switch lives in the shared profile config, which
    // other projects may still rely on, so a project sweep leaves it alone
    // (removing the plugin files is enough for Hermes to stop loading it).
    if (!global) return { paths: [], keyOperations: [] };
    const ownershipPath = join(
      outputRoot,
      getHermesagentRelativeFilePath({
        global,
        relativeFilePath: HERMESAGENT_RULESYNC_COMMANDS_PLUGIN_OWNERSHIP_PATH,
      }),
    );
    const ownershipMarker = existingFiles.find((file) => file.getFilePath() === ownershipPath);
    // Decided after the base sweep, from what it actually removed (or would
    // remove under `--check`): a marker it refused to delete — one reached
    // through a link out of the root — stays in place, and disabling the
    // plugin while its marker survives would leave the two out of step.
    const shouldDisableHermesCommandsPlugin =
      ownershipMarker !== undefined &&
      removedPaths.some(
        (removed) =>
          removed.kind === "file" && removed.path === ownershipMarker.getRelativePathFromCwd(),
      );

    const unchanged: ToolCommandAfterOrphanSweepResult = { paths: [], keyOperations: [] };
    if (!shouldDisableHermesCommandsPlugin) return unchanged;
    const relativeConfigPath = getHermesagentRelativeFilePath({
      global,
      relativeFilePath: HERMESAGENT_CONFIG_FILE_PATH,
    });
    const configPath = join(outputRoot, relativeConfigPath);
    if (
      await refusesWriteOutsideRoot({
        logger,
        rootPath: outputRoot,
        targetPath: configPath,
      })
    ) {
      return unchanged;
    }
    // A preview starts from what the run's writes would have left — the
    // subagents plugin enabled in the same file, say — as the real sweep does.
    const previewed = dryRun ? getPreviewWrite(configPath) : undefined;
    const currentContent =
      previewed !== undefined ? previewed : await readFileContentOrNull(configPath);
    if (currentContent === null) return unchanged;
    const nextContent = getDisabledHermesCommandsPluginConfigContent({
      currentContent,
      global,
    });
    if (nextContent === currentContent) return unchanged;

    // Project commands plugins are enabled under the same name in this file,
    // so turning the switch off stops them too until a project generate
    // re-enables it. Say so rather than letting project commands vanish.
    logger.warn(
      `Disabling the Hermes rulesync-commands plugin in ${relativeConfigPath}. Project ` +
        "commands plugins share this switch and stop loading until you run " +
        "`rulesync generate` in those projects again.",
    );
    await warnIfWriteFollowsLink({ logger, rootPath: outputRoot, targetPath: configPath });
    if (dryRun) {
      logger.info(`[DRY RUN] Would write: ${configPath}`);
      recordPreviewWrite({ filePath: configPath, content: nextContent });
    } else {
      await writeFileContent(configPath, nextContent);
    }
    return describeAfterOrphanSweepWrite({
      relativePath: relativeConfigPath,
      existingContent: currentContent,
      newContent: nextContent,
    });
  }

  static override async fromFile({
    global = false,
    outputRoot = process.cwd(),
    relativeFilePath,
    validate = true,
  }: ToolCommandFromFileParams): Promise<HermesagentCommand> {
    const relativeDirPath = this.getSettablePaths({ global }).relativeDirPath;
    return new HermesagentCommand({
      fileContent: await readFileContent(join(outputRoot, relativeDirPath, relativeFilePath)),
      global,
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      validate,
    });
  }

  static override forDeletion({
    global = false,
    outputRoot,
    relativeDirPath,
    relativeFilePath,
  }: ToolCommandForDeletionParams): HermesagentCommand {
    return new HermesagentCommand({
      fileContent: "",
      global,
      outputRoot,
      relativeDirPath,
      relativeFilePath,
      validate: false,
    });
  }

  static override fromRulesyncCommand({
    outputRoot,
    rulesyncCommand,
    global = false,
  }: ToolCommandFromRulesyncCommandParams): HermesagentCommand {
    const slug = hermesSlashName(basename(rulesyncCommand.getRelativeFilePath(), ".md"));
    const spec: HermesCommandSpec = {
      slug,
      description: rulesyncCommand.getFrontmatter().description ?? `${slug} command`,
      prompt: rulesyncCommand.getBody(),
    };
    return new HermesagentCommand({
      outputRoot,
      relativeDirPath: this.getSettablePaths({ global }).relativeDirPath,
      relativeFilePath: `${slug}.json`,
      fileContent: `${JSON.stringify(spec, null, 2)}\n`,
      global,
    });
  }

  validate(): ValidationResult {
    try {
      const result = v.safeParse(HermesCommandSpecSchema, JSON.parse(blankBom(this.fileContent)));
      if (result.success) return { success: true, error: null };
      return { success: false, error: result.error };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error : new Error(String(error)) };
    }
  }

  toRulesyncCommand(): RulesyncCommand {
    const spec = v.parse(HermesCommandSpecSchema, JSON.parse(blankBom(this.fileContent)));
    return new RulesyncCommand({
      relativeDirPath: RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
      relativeFilePath: `${spec.slug}.md`,
      frontmatter: { description: spec.description },
      body: spec.prompt,
      outputRoot: getHermesagentRulesyncOutputRoot({
        nativeOutputRoot: this.outputRoot,
        global: this.global,
      }),
    });
  }
}
