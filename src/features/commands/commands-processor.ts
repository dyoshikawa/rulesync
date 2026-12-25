import { basename, dirname, join, relative } from "node:path";

import {
  COMMANDS_FEATURE_SUBDIR,
  CURATED_COMMANDS_FEATURE_SUBDIR,
  RULESYNC_COMMANDS_RELATIVE_DIR_PATH,
  RULESYNC_CURATED_COMMANDS_RELATIVE_DIR_PATH,
} from "../../constants/rulesync-paths.js";
import { AiFile } from "../../types/ai-file.js";
import {
  ClaimedIdentities,
  FeatureProcessor,
  filterCuratedShadowedByLocal,
  mergeByCaseInsensitiveIdentity,
} from "../../types/feature-processor.js";
import type { FlattenedCommandNaming } from "../../types/features.js";
import { RulesyncFile } from "../../types/rulesync-file.js";
import { ToolFile } from "../../types/tool-file.js";
import { commandsProcessorToolTargetTuple } from "../../types/tool-target-tuples.js";
import type { ToolTarget } from "../../types/tool-targets.js";
import { quoteForLog, stripControlCharacters } from "../../utils/control-characters.js";
import {
  CURATED_COMMAND_FRONTMATTER_KEYS,
  keepCuratedFrontmatterKeys,
} from "../../utils/curated-frontmatter.js";
import { formatError } from "../../utils/error.js";
import {
  checkPathTraversal,
  directoryExistsStrict,
  findFilesByGlobs,
  subdirectoryDepthOf,
  toPosixPath,
  displayPath,
} from "../../utils/file.js";
import type { Logger } from "../../utils/logger.js";
import * as v from "../../utils/valibot.js";
import { skipsCommittedOutputSweep } from "../shared/committed-output.js";
import { AgentsmdCommand } from "./agentsmd-command.js";
import { AiderdeskCommand } from "./aiderdesk-command.js";
import { AntigravityCliCommand } from "./antigravity-cli-command.js";
import { AntigravityIdeCommand } from "./antigravity-ide-command.js";
import { AugmentcodeCommand } from "./augmentcode-command.js";
import { AugmentcodePluginCommand } from "./augmentcode-plugin-command.js";
import { BobCommand } from "./bob-command.js";
import { ClaudecodeCommand } from "./claudecode-command.js";
import { ClaudecodePluginCommand } from "./claudecode-plugin-command.js";
import { ClineCommand } from "./cline-command.js";
import { CodebuddyCommand } from "./codebuddy-command.js";
import { CodewhaleCommand } from "./codewhale-command.js";
import { CodexcliCommand } from "./codexcli-command.js";
import { CommandcodeCommand } from "./commandcode-command.js";
import { ContinueCommand } from "./continue-command.js";
import { CopilotCommand } from "./copilot-command.js";
import { CopilotcliPluginCommand } from "./copilotcli-plugin-command.js";
import { CrushCommand } from "./crush-command.js";
import { CursorCommand } from "./cursor-command.js";
import { DevinCommand } from "./devin-command.js";
import { FactorydroidCommand } from "./factorydroid-command.js";
import { FreehandCommand } from "./freehand-command.js";
import { GajaecodeCommand } from "./gajaecode-command.js";
import { GitlabduoCommand } from "./gitlabduo-command.js";
import { GitlabduoPluginCommand } from "./gitlabduo-plugin-command.js";
import { GooseCommand } from "./goose-command.js";
import { GrokbuildCommand } from "./grokbuild-command.js";
import { HermesagentCommand } from "./hermesagent-command.js";
import { JunieCommand } from "./junie-command.js";
import { KiloCommand } from "./kilo-command.js";
import { KimiCodeCommand } from "./kimi-code-command.js";
import { KimiCodePluginCommand } from "./kimi-code-plugin-command.js";
import { KiroCliCommand } from "./kiro-cli-command.js";
import { KiroCommand } from "./kiro-command.js";
import { KiroIdeCommand } from "./kiro-ide-command.js";
import { LettacodeCommand } from "./lettacode-command.js";
import { MakiCommand } from "./maki-command.js";
import { MimocodeCommand } from "./mimocode-command.js";
import { OmpCommand } from "./omp-command.js";
import { OpenCodeCommand } from "./opencode-command.js";
import { Opencodev1Command } from "./opencodev1-command.js";
import { PiCommand } from "./pi-command.js";
import { QoderCommand } from "./qoder-command.js";
import { QodercnCommand } from "./qodercn-command.js";
import { QwencodeCommand } from "./qwencode-command.js";
import { ReasonixCommand } from "./reasonix-command.js";
import { RooCommand } from "./roo-command.js";
import { RovoCommand } from "./rovo-command.js";
import { RovodevCommand } from "./rovodev-command.js";
import { RulesyncCommand } from "./rulesync-command.js";
import { TabnineCommand } from "./tabnine-command.js";
import { TaktCommand } from "./takt-command.js";
import { TheiaCommand } from "./theia-command.js";
import {
  ToolCommand,
  ToolCommandAfterOrphanSweepParams,
  ToolCommandAfterOrphanSweepResult,
  ToolCommandIndexBlockingOrphanSweepParams,
  ToolCommandForDeletionParams,
  ToolCommandFromFileParams,
  ToolCommandFromRulesyncCommandParams,
  ToolCommandSettablePaths,
} from "./tool-command.js";
import { TraeCommand } from "./trae-command.js";
import { WarpCommand } from "./warp-command.js";
import { ZcodeCommand } from "./zcode-command.js";
import { ZcodePluginCommand } from "./zcode-plugin-command.js";
import { ZedCommand } from "./zed-command.js";
import { ZoocodeCommand } from "./zoocode-command.js";

/** The first command of a run that writes a given tool file (`skipOutputPathCollision`). */
type OutputPathOrigin = {
  originalPath: string;
  flattenedPath: string;
  curated: boolean;
  index: number;
};

/** Whether a rulesync command was installed from `sources` (`commands/.curated/`). */
function isCuratedRulesyncCommand(rulesyncCommand: RulesyncCommand): boolean {
  return rulesyncCommand
    .getRelativeDirPath()
    .split(/[\\/]/)
    .includes(basename(CURATED_COMMANDS_FEATURE_SUBDIR));
}

/**
 * Factory entry for each tool command class.
 * Stores the class reference and metadata for a tool.
 */
type ToolCommandFactory = {
  class: {
    isTargetedByRulesyncCommand(rulesyncCommand: RulesyncCommand): boolean;
    fromRulesyncCommand(params: ToolCommandFromRulesyncCommandParams): ToolCommand;
    fromFile(params: ToolCommandFromFileParams): Promise<ToolCommand>;
    forDeletion(params: ToolCommandForDeletionParams): ToolCommand;
    getSettablePaths(options?: { global?: boolean }): ToolCommandSettablePaths;
    /**
     * Optional import-only hook: load extra commands that are not discoverable
     * as standalone files (e.g. OpenCode commands defined inline in
     * `opencode.json`). Invoked by {@link loadToolFiles} for the import
     * direction only, never for orphan deletion.
     */
    loadAdditionalImportFiles?(params: {
      outputRoot: string;
      global: boolean;
      logger?: Logger;
    }): Promise<ToolCommand[]>;
    /**
     * Optional hook for tools that need a shared/aggregate file alongside the
     * per-command files (e.g. Rovo Dev's `prompts.yml` manifest). See
     * {@link ToolCommand.getAuxiliaryFiles}.
     */
    getAuxiliaryFiles?(params: {
      toolCommands: ToolCommand[];
      outputRoot?: string;
      global?: boolean;
      forDeletion?: boolean;
      logger?: Logger;
    }): Promise<ToolFile[]> | ToolFile[];
    /**
     * Optional import-only filter: whether a file found in the commands
     * directory is a command at all. Set by a tool whose commands directory
     * also holds files that are not commands (Theia's `.prompts/` keeps plain
     * prompt fragments beside the `isCommand: true` templates); the rest are
     * left out of the import. Absent means every file is a command.
     */
    isImportable?(toolCommand: ToolCommand): boolean;
    /** See {@link ToolCommand.findIndexBlockingOrphanSweep}. */
    findIndexBlockingOrphanSweep?(
      params: ToolCommandIndexBlockingOrphanSweepParams,
    ): Promise<string | undefined>;
    /** See {@link ToolCommand.afterOrphanSweep}. */
    afterOrphanSweep?(
      params: ToolCommandAfterOrphanSweepParams,
    ): Promise<ToolCommandAfterOrphanSweepResult>;
    /**
     * Optional filter over the files the `--delete` sweep would consider, for a
     * tool whose legacy commands directory may hold files the user wrote and
     * the sweep must not take (Codex CLI's `~/.codex/prompts/`).
     * `rulesyncCommands` are the commands this run emits, as converted (after
     * flattening). Absent means every file found is a candidate.
     */
    selectDeletableFiles?(params: {
      toolCommands: ToolCommand[];
      rulesyncCommands: readonly RulesyncCommand[];
      outputRoot: string;
      logger?: Logger;
    }): Promise<ToolCommand[]>;
    /**
     * Optional hook for a tool whose commands live in a tree another feature
     * owns but can be recognized there (Codex CLI's marked `.agents/skills/`
     * directories): the files removed commands left behind, for the `--delete`
     * sweep. Asked in either scope, whether or not the tree is scanned.
     */
    loadOrphanSkillFiles?(params: {
      outputRoot: string;
      inputRoots: readonly string[];
      global: boolean;
    }): Promise<ToolCommand[]>;
    /**
     * Optional filter over what the sweep is about to remove, after the files
     * other targets claim were dropped, for a tool whose commands are several
     * files that must go together.
     */
    rejectPartlyClaimedDirs?(files: AiFile[]): AiFile[];
    canDeleteAuxiliaryFiles?(params: {
      outputRoot: string;
      global?: boolean;
    }): Promise<boolean> | boolean;
    validateRulesyncCommands?(params: {
      inputRoots: readonly string[];
      rulesyncCommands: RulesyncCommand[];
      logger: Logger;
      global?: boolean;
    }): Promise<void> | void;
    /**
     * Optional per-command write gate: the reason this tool must not emit the
     * given command, or `null` when it may. It runs on the command as it will
     * be written — after flattening for tools without subdirectory support —
     * so the check sees the name the tool would actually load. A blocked
     * command is skipped with a warning; the rest of the run is unaffected.
     * The reason is logged verbatim, so it must not embed anything read off
     * disk. `inputRoots` lets a tool cross-reference other `.rulesync/`
     * sources (e.g. a skill of the same name that owns the output path).
     */
    getWriteBlockReason?(params: {
      rulesyncCommand: RulesyncCommand;
      global: boolean;
      inputRoots: readonly string[];
      /**
       * The root the command is written under, for a tool that inspects what
       * already sits at its output path (Copilot refuses to overwrite a
       * hand-written personal skill in `~/.copilot/skills/`).
       */
      outputRoot: string;
      /**
       * Every target that generates commands into the same output root in
       * this run, for a tool whose output can collide with another target's
       * (Zed and Antigravity both emit commands into `.agents/skills/`).
       */
      runToolTargets: readonly ToolTarget[];
    }): Promise<string | null> | string | null;
  };
  meta: {
    /** File extension for the command file */
    extension: "json" | "md" | "mdc" | "toml" | "prompt.md" | "prompttemplate" | "yaml";
    /** Whether the tool supports project-level commands */
    supportsProject: boolean;
    /** Whether the tool supports global (user-level) commands */
    supportsGlobal: boolean;
    /** Whether the command is simulated (embedded in rules) */
    isSimulated: boolean;
    /** Whether the tool supports subdirectory paths in commands */
    supportsSubdirectory: boolean;
    /**
     * With {@link supportsSubdirectory}, the deepest directory level the tool
     * reads: `1` means `git/commit.md` but not `git/sub/commit.md` (Junie
     * reads only immediate subdirectories). Deeper rulesync sources are
     * skipped with a warning, and import scans only that deep. Unset means no
     * limit.
     */
    maxSubdirectoryDepth?: number;
    /**
     * When true, {@link CommandsProcessor.loadToolFiles} never scans the
     * tool's output tree: the commands surface is emitted into a directory
     * owned by another feature (e.g. the skills tree), so import and
     * generate-delete must be no-ops for this target instead of picking up —
     * or crashing on — files that feature (or the user) placed there.
     */
    skipToolFileScan?: boolean;
    /**
     * Like {@link skipToolFileScan}, but only in global scope: the project
     * scope still scans its legacy tree (Copilot's `.github/prompts/`), while
     * the global commands surface lives only in a tree another feature owns
     * (Copilot's `~/.copilot/skills/`).
     */
    skipGlobalToolFileScan?: boolean;
    /**
     * The opposite of {@link skipGlobalToolFileScan}: only the global scope has
     * a legacy tree to scan (Codex CLI's `~/.codex/prompts/`), while the project
     * commands surface lives only in a tree another feature owns
     * (`.agents/skills/`).
     */
    skipProjectToolFileScan?: boolean;
    /**
     * Whether the upstream tool reads the project commands from the
     * **committed** repository through a root too generic to ignore (Letta
     * Code's repository-root `.commands/`). The gitignore derivation skips such
     * outputs: a recursive entry for `.commands/` would hide hand-authored
     * prompts that belong in version control.
     *
     * The `--delete` orphan sweep also leaves such a project root alone: it
     * routinely holds hand-authored commands that no `.rulesync/commands/`
     * source accounts for, and nothing on disk tells them apart from a command
     * rulesync generated earlier. Generation still overwrites the commands it
     * emits; a stale generated command there has to be removed by hand. Global
     * scope is swept as usual.
     */
    committedOutput?: boolean;
    failOnFlattenCollision?: boolean;
    /**
     * When true, two commands whose tool files land on the same output path
     * although their (flattened) source paths differ — a tool that normalizes
     * names further, like Copilot lowercasing skill names so `Deploy.md` and
     * `deploy.md` both become `deploy/SKILL.md` — do not overwrite each other
     * silently: one is kept and the other is skipped with a warning. A local
     * command beats a curated (`sources`) one and, between two of the same
     * kind, the later one (a later input root) wins.
     */
    skipOutputPathCollision?: boolean;
    /**
     * When true, a command from `loadAdditionalImportFiles` is treated as a
     * duplicate of an already-loaded one whose *basename* matches, not just its
     * whole path. Set it when the secondary source is another directory root
     * that may hold the same command flattened; leave it off when the secondary
     * source is an inline block, where a nested file and a same-named entry are
     * genuinely two commands.
     */
    matchAdditionalImportsByBasename?: boolean;
  };
};

/**
 * Supported tool targets for CommandsProcessor.
 * Using a tuple to preserve order for consistent iteration.
 */

export type CommandsProcessorToolTarget = (typeof commandsProcessorToolTargetTuple)[number];

// Schema for runtime validation
export const CommandsProcessorToolTargetSchema = v.picklist(commandsProcessorToolTargetTuple);

/**
 * Factory Map mapping tool targets to their command factories.
 * Using Map to preserve insertion order for consistent iteration.
 */
export const toolCommandFactories = new Map<CommandsProcessorToolTarget, ToolCommandFactory>([
  [
    "agentsmd",
    {
      class: AgentsmdCommand,
      meta: {
        extension: "md",
        supportsProject: true,
        supportsGlobal: false,
        isSimulated: true,
        supportsSubdirectory: false,
      },
    },
  ],
  [
    "aiderdesk",
    {
      // `.aider-desk/commands/` (project) and `~/.aider-desk/commands/`
      // (global), read recursively (`review/uncommitted.md` is a command too).
      // https://github.com/magiksoft/aider-desk/blob/main/docs-site/docs/core/commands.md
      class: AiderdeskCommand,
      meta: {
        extension: "md",
        supportsProject: true,
        supportsGlobal: true,
        isSimulated: false,
        supportsSubdirectory: true,
      },
    },
  ],
  [
    "antigravity-cli",
    {
      class: AntigravityCliCommand,
      meta: {
        // Antigravity retires workflows on 2026-10-19, so commands are emitted
        // as skills (`.agents/skills/<name>/SKILL.md`, invoked as `/<name>`).
        // The settable path stays the legacy workflows directory, so import
        // and the `--delete` sweep still read previously generated workflows.
        extension: "md",
        supportsProject: true,
        supportsGlobal: true,
        isSimulated: false,
        supportsSubdirectory: false,
      },
    },
  ],
  [
    "antigravity-ide",
    {
      class: AntigravityIdeCommand,
      meta: {
        // Same skills-surface layout as `antigravity-cli` above.
        extension: "md",
        supportsProject: true,
        supportsGlobal: true,
        isSimulated: false,
        supportsSubdirectory: false,
      },
    },
  ],
  [
    "augmentcode",
    {
      class: AugmentcodeCommand,
      meta: {
        extension: "md",
        supportsProject: true,
        supportsGlobal: true,
        isSimulated: false,
        // Auggie namespaces a nested command by its directory:
        // `.augment/commands/frontend/component.md` is `/frontend:component`.
        // https://docs.augmentcode.com/cli/custom-commands
        supportsSubdirectory: true,
        // The secondary root is `.agents/commands/`, which rulesync writes for
        // `agentsmd` with namespaces flattened.
        matchAdditionalImportsByBasename: true,
      },
    },
  ],
  [
    "augmentcode-plugin",
    {
      // `<plugin>/commands/`; Auggie namespaces nested directories with `:`
      // under the plugin's own prefix. https://docs.augmentcode.com/cli/plugins
      class: AugmentcodePluginCommand,
      meta: {
        extension: "md",
        supportsProject: true,
        supportsGlobal: false,
        isSimulated: false,
        supportsSubdirectory: true,
      },
    },
  ],
  [
    "bob",
    {
      class: BobCommand,
      meta: {
        // IBM Bob reads Markdown slash commands from `<project>/.bob/commands/`
        // and `~/.bob/commands/`. Bob is Roo-derived and its docs recommend
        // grouping related commands in subdirectories, so nested paths are
        // kept like Roo's.
        // https://bob.ibm.com/docs/ide/features/slash-commands
        extension: "md",
        supportsProject: true,
        supportsGlobal: true,
        isSimulated: false,
        supportsSubdirectory: true,
      },
    },
  ],
  [
    "claudecode",
    {
      class: ClaudecodeCommand,
      meta: {
        extension: "md",
        supportsProject: true,
        supportsGlobal: true,
        isSimulated: false,
        supportsSubdirectory: true,
      },
    },
  ],
  [
    "claudecode-plugin",
    {
      class: ClaudecodePluginCommand,
      meta: {
        extension: "md",
        supportsProject: true,
        supportsGlobal: false,
        isSimulated: false,
        supportsSubdirectory: true,
      },
    },
  ],
  [
    "claudecode-legacy",
    {
      class: ClaudecodeCommand,
      meta: {
        extension: "md",
        supportsProject: true,
        supportsGlobal: true,
        isSimulated: false,
        supportsSubdirectory: true,
      },
    },
  ],
  [
    "cline",
    {
      class: ClineCommand,
      meta: {
        extension: "md",
        supportsProject: true,
        supportsGlobal: true,
        isSimulated: false,
        supportsSubdirectory: false,
      },
    },
  ],
  [
    "codebuddy",
    {
      class: CodebuddyCommand,
      meta: {
        // CodeBuddy Code reads Markdown slash commands from
        // `.codebuddy/commands/` (subdirectories become `/dir:name`) and
        // `~/.codebuddy/commands/`.
        // https://www.codebuddy.ai/docs/cli/slash-commands
        extension: "md",
        supportsProject: true,
        supportsGlobal: true,
        isSimulated: false,
        supportsSubdirectory: true,
      },
    },
  ],
  [
    "codewhale",
    {
      class: CodewhaleCommand,
      meta: {
        // Codewhale reads Markdown user commands from `.codewhale/commands/`
        // (trusted workspaces only) and `~/.codewhale/commands/`, scanning
        // each directory flat.
        // https://github.com/Hmbown/Codewhale/blob/main/docs/architecture/command-dispatch.md
        extension: "md",
        supportsProject: true,
        supportsGlobal: true,
        isSimulated: false,
        supportsSubdirectory: false,
      },
    },
  ],
  [
    "codexcli",
    {
      class: CodexcliCommand,
      meta: {
        // Codex CLI removed custom prompts in rust-v0.118.0, so commands are
        // emitted as user-invoked skills: `.agents/skills/<slug>/` (project)
        // and `~/.agents/skills/<slug>/` (global). The skills feature owns that
        // tree, so it is never scanned here. Only the legacy
        // `~/.codex/prompts/` is, for `import --global` and for the `--delete`
        // sweep, which `selectDeletableFiles` narrows.
        // https://github.com/openai/codex/pull/16115
        extension: "md",
        supportsProject: true,
        supportsGlobal: true,
        isSimulated: false,
        supportsSubdirectory: false,
        skipOutputPathCollision: true,
        skipProjectToolFileScan: true,
      },
    },
  ],
  [
    "commandcode",
    {
      class: CommandcodeCommand,
      meta: {
        extension: "md",
        supportsProject: true,
        supportsGlobal: true,
        isSimulated: false,
        supportsSubdirectory: true,
      },
    },
  ],
  [
    "continue",
    {
      class: ContinueCommand,
      meta: {
        extension: "md",
        supportsProject: true,
        supportsGlobal: true,
        isSimulated: false,
        supportsSubdirectory: false,
      },
    },
  ],
  [
    "copilot",
    {
      class: CopilotCommand,
      meta: {
        // Prompt files run only in VS Code's deprecated Local harness (removed
        // by February 2027), so commands are emitted as skills
        // (`.github/skills/<name>/SKILL.md`, invoked as `/<name>`). The
        // settable path stays the legacy prompts directory, so import and the
        // `--delete` sweep still read previously generated prompt files.
        // Global commands go to the personal skills tree
        // (`~/.copilot/skills/<name>/SKILL.md`); prompt files never had a
        // home-relative location, so there is no legacy global tree to scan
        // (`skipGlobalToolFileScan`; `CopilotCommand.getSettablePaths` returns
        // the skills tree in that scope only for information — keep the two
        // in step, a scan of it would put a user's stray `*.prompt.md` file on
        // the `--delete` list).
        // https://code.visualstudio.com/docs/agents/reference/agent-skills-reference
        extension: "prompt.md",
        skipOutputPathCollision: true,
        skipGlobalToolFileScan: true,
        supportsProject: true,
        supportsGlobal: true,
        isSimulated: false,
        supportsSubdirectory: false,
      },
    },
  ],
  [
    "copilotcli-plugin",
    {
      // `<plugin>/com.github.copilot/commands/*.md` in an Agent Plugins 1.0
      // bundle. https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-plugin-reference
      class: CopilotcliPluginCommand,
      meta: {
        extension: "md",
        supportsProject: true,
        supportsGlobal: false,
        isSimulated: false,
        supportsSubdirectory: false,
      },
    },
  ],
  [
    "crush",
    {
      // `.crush/commands/` (project) and `~/.config/crush/commands/` (global).
      // Crush walks both recursively and joins the path segments with `:`
      // (`git/commit.md` is `project:git:commit`), so nesting is kept.
      // https://github.com/charmbracelet/crush/blob/v1.0.0/internal/commands/commands.go
      class: CrushCommand,
      meta: {
        extension: "md",
        supportsProject: true,
        supportsGlobal: true,
        isSimulated: false,
        supportsSubdirectory: true,
      },
    },
  ],
  [
    "cursor",
    {
      class: CursorCommand,
      meta: {
        extension: "md",
        supportsProject: true,
        supportsGlobal: true,
        isSimulated: false,
        supportsSubdirectory: false,
      },
    },
  ],
  [
    "factorydroid",
    {
      class: FactorydroidCommand,
      meta: {
        // Factory Droid custom slash commands are native Markdown files under
        // .factory/commands/ (project) and ~/.factory/commands/ (personal/global).
        // https://docs.factory.com/harness/custom-slash-commands
        extension: "md",
        supportsProject: true,
        supportsGlobal: true,
        isSimulated: false,
        supportsSubdirectory: false,
      },
    },
  ],
  [
    "freehand",
    {
      // `.freehand/commands/<name>.md` (project, trusted folders only) and
      // `~/.freehand/commands/<name>.md` (global, or `$FREEHAND_HOME/commands/`).
      // Freehand globs `*.md` directly in each directory, so subdirectories are
      // flattened.
      // https://github.com/microsoft/FreeHand/blob/v0.1.6/src/freehand/usercommands.py
      class: FreehandCommand,
      meta: {
        extension: "md",
        supportsProject: true,
        supportsGlobal: true,
        isSimulated: false,
        supportsSubdirectory: false,
      },
    },
  ],
  [
    "goose",
    {
      class: GooseCommand,
      meta: {
        extension: "yaml",
        supportsProject: true,
        supportsGlobal: true,
        isSimulated: false,
        // Non-recursive: project recipes live flat in `.goose/recipes/`, while
        // legacy subagent sub-recipes of earlier rulesync versions may remain in `.goose/recipes/subagents/` and must not
        // be picked up by the command importer.
        supportsSubdirectory: false,
      },
    },
  ],
  [
    "gitlabduo",
    {
      class: GitlabduoCommand,
      meta: {
        // `.agents/commands/*.md` (project) / `~/.gitlab/duo/commands/*.md`
        // (global). The scan is flat, so nested rulesync commands are
        // flattened onto their basename.
        // https://docs.gitlab.com/user/gitlab_duo_cli/customize/
        extension: "md",
        supportsProject: true,
        supportsGlobal: true,
        isSimulated: false,
        supportsSubdirectory: false,
      },
    },
  ],
  [
    "gitlabduo-plugin",
    {
      // `<plugin>/commands/*.md` in a GitLab Duo CLI plugin, scanned flat.
      // https://docs.gitlab.com/user/gitlab_duo_cli/customize/#create-a-plugin
      class: GitlabduoPluginCommand,
      meta: {
        extension: "md",
        supportsProject: true,
        supportsGlobal: false,
        isSimulated: false,
        supportsSubdirectory: false,
      },
    },
  ],
  [
    "grokbuild",
    {
      class: GrokbuildCommand,
      meta: {
        // `.grok/commands/*.md` (project) / `~/.grok/commands/*.md` (global).
        extension: "md",
        supportsProject: true,
        supportsGlobal: true,
        isSimulated: false,
        // Grok's `find_command_paths` scans `commands/` flat and
        // non-recursively, so nested rulesync commands are flattened onto
        // their basename rather than becoming `/namespace:command`.
        supportsSubdirectory: false,
      },
    },
  ],
  [
    "hermesagent",
    {
      class: HermesagentCommand,
      meta: {
        extension: "json",
        // Project scope writes the same plugin under the project's
        // `.hermes/plugins/`, which Hermes loads only behind its project-plugin
        // trust gate, like the subagents plugin.
        supportsProject: true,
        supportsGlobal: true,
        isSimulated: false,
        supportsSubdirectory: false,
        failOnFlattenCollision: true,
      },
    },
  ],
  [
    "junie",
    {
      class: JunieCommand,
      meta: {
        extension: "md",
        supportsProject: true,
        supportsGlobal: true,
        isSimulated: false,
        // Junie reads Markdown files in its command directories and their
        // immediate subdirectories; "the file name supplies the command name",
        // with no namespacing by directory (see JunieCommand's
        // `validateRulesyncCommands` for the clash warning).
        // https://junie.jetbrains.com/docs/custom-slash-commands.html
        supportsSubdirectory: true,
        maxSubdirectoryDepth: 1,
      },
    },
  ],
  [
    "kilo",
    {
      class: KiloCommand,
      meta: {
        extension: "md",
        supportsProject: true,
        supportsGlobal: true,
        isSimulated: false,
        supportsSubdirectory: false,
      },
    },
  ],
  [
    "kimi-code",
    {
      class: KimiCodeCommand,
      meta: {
        // Kimi Code registers every external Skill as a slash command
        // (`/skill:<name>`, `/<name>` shorthand) with `$ARGUMENTS` substitution
        // and has no other custom-command surface outside plugins, so commands
        // are emitted as `.kimi-code/skills/<slug>/SKILL.md` (project) and
        // `~/.kimi-code/skills/<slug>/SKILL.md` (global). The skills feature
        // owns that tree, so import and generate-delete never scan it —
        // mirrors the Devin, Warp and Hermes Agent commands targets.
        // https://moonshotai.github.io/kimi-code/en/reference/slash-commands.html
        extension: "md",
        supportsProject: true,
        supportsGlobal: true,
        isSimulated: false,
        supportsSubdirectory: false,
        skipToolFileScan: true,
      },
    },
  ],
  [
    "kimi-code-plugin",
    {
      // `<plugin>/commands/**/*.md`, registered as `/<plugin>:<name>` once the
      // manifest declares `"commands": "./commands/"`. Kimi collects the
      // directory recursively and names nested files by their relative path.
      // https://github.com/MoonshotAI/kimi-code/blob/%40moonshot-ai/kimi-code%402.1.1/docs/en/customization/plugins.md
      class: KimiCodePluginCommand,
      meta: {
        extension: "md",
        supportsProject: true,
        supportsGlobal: false,
        isSimulated: false,
        supportsSubdirectory: true,
      },
    },
  ],
  [
    "kiro",
    {
      class: KiroCommand,
      meta: {
        extension: "md",
        supportsProject: true,
        supportsGlobal: false,
        isSimulated: false,
        supportsSubdirectory: false,
      },
    },
  ],
  [
    // Kiro CLI reads user-wide prompts from `~/.kiro/prompts/` in addition to
    // the project-scope `.kiro/prompts/` (local takes precedence over global).
    // https://kiro.dev/docs/cli/chat/manage-prompts/
    "kiro-cli",
    {
      class: KiroCliCommand,
      meta: {
        extension: "md",
        supportsProject: true,
        supportsGlobal: true,
        isSimulated: false,
        supportsSubdirectory: false,
      },
    },
  ],
  [
    "kiro-ide",
    {
      class: KiroIdeCommand,
      meta: {
        extension: "md",
        supportsProject: true,
        supportsGlobal: false,
        isSimulated: false,
        supportsSubdirectory: false,
      },
    },
  ],
  [
    "lettacode",
    {
      // Letta Code custom slash commands: `*.md` files discovered recursively
      // under `.commands/` (project, at the working-directory root rather than
      // under `.letta/`) and `~/.letta/commands/` (global). Commands are
      // invoked by basename; subdirectories only organize files.
      // https://docs.letta.com/platform/cli/slash-commands
      class: LettacodeCommand,
      meta: {
        extension: "md",
        supportsProject: true,
        supportsGlobal: true,
        isSimulated: false,
        supportsSubdirectory: true,
        // The project `.commands/` is a generic repository-root directory that
        // is committed and may hold hand-written prompts: not gitignored, and
        // never swept by `--delete`.
        committedOutput: true,
      },
    },
  ],
  [
    "maki",
    {
      // `.maki/commands/` (project) and `~/.config/maki/commands/` (user).
      // https://maki.sh/docs/commands/
      class: MakiCommand,
      meta: {
        extension: "md",
        supportsProject: true,
        supportsGlobal: true,
        isSimulated: false,
        supportsSubdirectory: false,
      },
    },
  ],
  [
    "mimocode",
    {
      class: MimocodeCommand,
      meta: {
        extension: "md",
        supportsProject: true,
        supportsGlobal: true,
        isSimulated: false,
        supportsSubdirectory: true,
      },
    },
  ],
  [
    "gajaecode",
    {
      // `.gjc/commands/` (project) and `~/.gjc/agent/commands/` (global).
      // https://github.com/Yeachan-Heo/gajae-code/blob/main/docs/customization.md
      class: GajaecodeCommand,
      meta: {
        extension: "md",
        supportsProject: true,
        supportsGlobal: true,
        isSimulated: false,
        supportsSubdirectory: false,
      },
    },
  ],
  [
    "omp",
    {
      class: OmpCommand,
      meta: {
        extension: "md",
        supportsProject: true,
        supportsGlobal: true,
        isSimulated: false,
        supportsSubdirectory: false,
      },
    },
  ],
  [
    "opencode",
    {
      class: OpenCodeCommand,
      meta: {
        extension: "md",
        supportsProject: true,
        supportsGlobal: true,
        isSimulated: false,
        supportsSubdirectory: true,
      },
    },
  ],
  [
    "opencodev1",
    {
      class: Opencodev1Command,
      meta: {
        extension: "md",
        supportsProject: true,
        supportsGlobal: true,
        isSimulated: false,
        supportsSubdirectory: true,
      },
    },
  ],
  [
    "pi",
    {
      class: PiCommand,
      meta: {
        extension: "md",
        supportsProject: true,
        supportsGlobal: true,
        isSimulated: false,
        supportsSubdirectory: false,
      },
    },
  ],
  [
    "qoder",
    {
      // Qoder prompt commands are Markdown files under `.qoder/commands/`
      // (project) / `~/.qoder/commands/` (global); subdirectories namespace
      // the command (`git/commit.md` -> `/git:commit`).
      // https://docs.qoder.com/en/cli/04-extending-qoder-cli/command
      class: QoderCommand,
      meta: {
        extension: "md",
        supportsProject: true,
        supportsGlobal: true,
        isSimulated: false,
        supportsSubdirectory: true,
      },
    },
  ],
  [
    "qodercn",
    {
      // Qoder CN shares Qoder's `.qoder/commands/` project directory; user
      // commands live under `~/.qoder-cn/commands/`.
      // https://docs.qoder.cn/qoder/commands
      class: QodercnCommand,
      meta: {
        extension: "md",
        supportsProject: true,
        supportsGlobal: true,
        isSimulated: false,
        supportsSubdirectory: true,
      },
    },
  ],
  [
    "qwencode",
    {
      // Qwen Code custom commands are native Markdown files (TOML is deprecated
      // upstream) under `.qwen/commands/` (project) / `~/.qwen/commands/`
      // (global), with subdirectory namespacing (`git/commit.md` -> `/git:commit`).
      class: QwencodeCommand,
      meta: {
        extension: "md",
        supportsProject: true,
        supportsGlobal: true,
        isSimulated: false,
        supportsSubdirectory: true,
      },
    },
  ],
  [
    "reasonix",
    {
      // Reasonix custom slash commands are Markdown files under
      // `.reasonix/commands/` (project) / `~/.reasonix/commands/` (global),
      // directly analogous to Claude Code's `.claude/commands/` (subdirectory
      // namespacing included, e.g. `git/commit.md` -> `/git:commit`).
      class: ReasonixCommand,
      meta: {
        extension: "md",
        supportsProject: true,
        supportsGlobal: true,
        isSimulated: false,
        supportsSubdirectory: true,
      },
    },
  ],
  [
    "roo",
    {
      class: RooCommand,
      meta: {
        // Roo reads project `.roo/commands/` and global `~/.roo/commands/`
        // (project wins on a name collision), same relative dir at both
        // scopes. Verified at the final v3.54.0 tag.
        extension: "md",
        supportsProject: true,
        supportsGlobal: true,
        isSimulated: false,
        supportsSubdirectory: true,
      },
    },
  ],
  [
    "zoocode",
    {
      // Zoo Code keeps Roo's commands layout.
      class: ZoocodeCommand,
      meta: {
        extension: "md",
        supportsProject: true,
        supportsGlobal: true,
        isSimulated: false,
        supportsSubdirectory: true,
      },
    },
  ],
  [
    // Rovo CLI, the successor to Rovo Dev CLI, reads the same saved prompts
    // from `~/.rovo/prompts.yml` and `~/.rovo/prompts/`, not `~/.rovodev/`.
    // Global-only, like the rest of the `rovo` target.
    "rovo",
    {
      class: RovoCommand,
      meta: {
        extension: "md",
        supportsProject: false,
        supportsGlobal: true,
        isSimulated: false,
        supportsSubdirectory: false,
      },
    },
  ],
  [
    // Rovo Dev CLI "saved prompts": a `prompts.yml` manifest (one entry per
    // prompt: `{ name, description, content_file }`) plus per-prompt Markdown
    // content files. Discovered in repo-root `.rovodev/`, cwd `.rovodev/`, and
    // global `~/.rovodev/`. Content files live under `.rovodev/prompts/`
    // (project) / `~/.rovodev/prompts/` (global); the manifest is regenerated
    // via `RovodevCommand.getAuxiliaryFiles`.
    // https://support.atlassian.com/rovo/docs/save-and-reuse-a-prompt-in-rovo-dev-cli/
    "rovodev",
    {
      class: RovodevCommand,
      meta: {
        extension: "md",
        supportsProject: true,
        supportsGlobal: true,
        isSimulated: false,
        supportsSubdirectory: false,
      },
    },
  ],
  [
    "tabnine",
    {
      class: TabnineCommand,
      meta: {
        // Tabnine CLI reads TOML slash commands from `<project>/.tabnine/agent/commands/`
        // and `~/.tabnine/agent/commands/`; a nested path becomes a namespaced
        // command (`ns/name.toml` -> `/ns:name`).
        // https://docs.tabnine.com/main/getting-started/tabnine-cli/features/commands
        extension: "toml",
        supportsProject: true,
        supportsGlobal: true,
        isSimulated: false,
        supportsSubdirectory: true,
      },
    },
  ],
  [
    "takt",
    {
      class: TaktCommand,
      meta: {
        extension: "md",
        supportsProject: true,
        supportsGlobal: true,
        isSimulated: false,
        supportsSubdirectory: false,
      },
    },
  ],
  [
    "theia",
    {
      // Theia AI slash commands are prompt templates with `isCommand: true`
      // frontmatter in the workspace template directory (default `.prompts/`,
      // read at its top level only). User template directories differ per
      // Theia-based product and are undocumented, so project scope only.
      // https://theia-ide.org/docs/user_ai/#slash-commands
      class: TheiaCommand,
      meta: {
        extension: "prompttemplate",
        supportsProject: true,
        supportsGlobal: false,
        isSimulated: false,
        supportsSubdirectory: false,
        // `.prompts/` also holds hand-written prompt fragments and agent
        // prompt overrides that no `.rulesync/commands/` source accounts for:
        // not gitignored, and never swept by `--delete`.
        committedOutput: true,
      },
    },
  ],
  [
    "trae",
    {
      // Trae custom commands are Markdown files under `.trae/commands/`
      // (project, up to three nested directory levels) / `~/.trae/commands/`
      // (global), with `name` / `description` frontmatter.
      // https://docs.trae.ai/ide/slash-commands?_lang=en
      class: TraeCommand,
      meta: {
        extension: "md",
        supportsProject: true,
        supportsGlobal: true,
        isSimulated: false,
        supportsSubdirectory: true,
      },
    },
  ],
  [
    "devin",
    {
      class: DevinCommand,
      meta: {
        // Devin has no standalone workflows/commands component anymore —
        // slash commands are Skills, so commands are emitted as
        // `.devin/skills/<slug>/SKILL.md` (project) and
        // `~/.config/devin/skills/<slug>/SKILL.md` (global). The skills
        // feature owns that tree, so import and generate-delete never scan
        // it — mirrors the Hermes Agent commands target.
        extension: "md",
        supportsProject: true,
        supportsGlobal: true,
        isSimulated: false,
        supportsSubdirectory: false,
        skipToolFileScan: true,
      },
    },
  ],
  [
    "warp",
    {
      class: WarpCommand,
      meta: {
        // Warp's custom slash-command surface is skills (`/{skill-name}` with
        // `$ARGUMENTS` substitution), so commands are emitted as
        // `.warp/skills/<slug>/SKILL.md` (project) and
        // `~/.warp/skills/<slug>/SKILL.md` (global). The skills feature owns
        // that tree, so import and generate-delete never scan it — mirrors
        // the Devin and Hermes Agent commands targets.
        extension: "md",
        supportsProject: true,
        supportsGlobal: true,
        isSimulated: false,
        supportsSubdirectory: false,
        skipToolFileScan: true,
      },
    },
  ],
  [
    "zcode",
    {
      class: ZcodeCommand,
      meta: {
        // ZCode reads Markdown slash commands from `<project>/.zcode/commands/`
        // and `~/.zcode/commands/`. https://zcode.z.ai/en/docs/commands
        extension: "md",
        supportsProject: true,
        supportsGlobal: true,
        isSimulated: false,
        supportsSubdirectory: false,
      },
    },
  ],
  [
    "zcode-plugin",
    {
      // `<plugin>/commands/*.md`, parsed like `.zcode/commands/`.
      // https://zcode.z.ai/en/docs/plugin
      class: ZcodePluginCommand,
      meta: {
        extension: "md",
        supportsProject: true,
        supportsGlobal: false,
        isSimulated: false,
        supportsSubdirectory: false,
      },
    },
  ],
  [
    "zed",
    {
      class: ZedCommand,
      meta: {
        // Zed has no command file format: every skill is a `/name` slash
        // command, and `disable-model-invocation: true` keeps it user-invoked.
        // Commands are emitted as `.agents/skills/<name>/SKILL.md` (project)
        // and `~/.agents/skills/<name>/SKILL.md` (global). The skills feature
        // owns that tree, so import and generate-delete never scan it —
        // mirrors the Devin, Warp and Kimi Code commands targets.
        // https://zed.dev/docs/ai/skills
        extension: "md",
        supportsProject: true,
        supportsGlobal: true,
        isSimulated: false,
        supportsSubdirectory: false,
        skipToolFileScan: true,
      },
    },
  ],
]);

/**
 * The globs that find a tool's command files: flat only, every depth, or up to
 * `maxSubdirectoryDepth` levels (`*.md` and `*\/*.md` for a depth of 1).
 */
function toolCommandGlobs(meta: ToolCommandFactory["meta"]): string | string[] {
  const filePattern = `*.${meta.extension}`;
  if (!meta.supportsSubdirectory) return filePattern;
  if (meta.maxSubdirectoryDepth === undefined) return `**/${filePattern}`;
  return Array.from(
    { length: meta.maxSubdirectoryDepth + 1 },
    (_, depth) => `${"*/".repeat(depth)}${filePattern}`,
  );
}

/**
 * Factory retrieval function type for dependency injection.
 * Allows injecting custom factory implementations for testing purposes.
 */
type GetFactory = (target: CommandsProcessorToolTarget) => ToolCommandFactory;

const defaultGetFactory: GetFactory = (target) => {
  const factory = toolCommandFactories.get(target);
  if (!factory) {
    throw new Error(`Unsupported tool target: ${target}`);
  }
  return factory;
};

// Derive tool target arrays from factory metadata
const allToolTargetKeys = [...toolCommandFactories.keys()];

const commandsProcessorToolTargets: ToolTarget[] = allToolTargetKeys.filter((target) => {
  const factory = toolCommandFactories.get(target);
  return factory?.meta.supportsProject ?? false;
});

const commandsProcessorToolTargetsSimulated: ToolTarget[] = allToolTargetKeys.filter((target) => {
  const factory = toolCommandFactories.get(target);
  return factory?.meta.isSimulated ?? false;
});

const commandsProcessorToolTargetsGlobal: ToolTarget[] = allToolTargetKeys.filter((target) => {
  const factory = toolCommandFactories.get(target);
  return factory?.meta.supportsGlobal ?? false;
});

export class CommandsProcessor extends FeatureProcessor {
  private readonly toolTarget: CommandsProcessorToolTarget;
  private readonly global: boolean;

  protected override isGlobalScope(): boolean {
    return this.global;
  }

  protected override sweepsThroughInRootLinks(): boolean {
    return this.global;
  }
  private readonly getFactory: GetFactory;
  private readonly flattenedCommandNaming: FlattenedCommandNaming;
  private readonly runToolTargets: readonly ToolTarget[];
  /** The commands this run emitted, as converted; see `selectDeletableFiles`. */
  private emittedRulesyncCommands: readonly RulesyncCommand[] = [];

  constructor({
    outputRoot = process.cwd(),
    inputRoots,
    toolTarget,
    global = false,
    getFactory = defaultGetFactory,
    dryRun = false,
    flattenedCommandNaming = "basename",
    runToolTargets = [],
    logger,
  }: {
    outputRoot?: string;
    inputRoots?: readonly [string, ...string[]] | readonly string[];
    toolTarget: ToolTarget;
    global?: boolean;
    getFactory?: GetFactory;
    dryRun?: boolean;
    flattenedCommandNaming?: FlattenedCommandNaming;
    /** See `getWriteBlockReason`'s `runToolTargets`. */
    runToolTargets?: readonly ToolTarget[];
    logger: Logger;
  }) {
    super({ outputRoot, inputRoots, dryRun, logger });
    const result = v.safeParse(CommandsProcessorToolTargetSchema, toolTarget);
    if (!result.success) {
      throw new Error(
        `Invalid tool target for CommandsProcessor: ${toolTarget}. ${formatError(result.error)}`,
      );
    }
    this.toolTarget = result.data;
    this.global = global;
    this.getFactory = getFactory;
    this.flattenedCommandNaming = flattenedCommandNaming;
    this.runToolTargets = runToolTargets;
  }

  async convertRulesyncFilesToToolFiles(rulesyncFiles: RulesyncFile[]): Promise<ToolFile[]> {
    const rulesyncCommands = rulesyncFiles.filter(
      (file): file is RulesyncCommand => file instanceof RulesyncCommand,
    );

    const factory = this.getFactory(this.toolTarget);
    await factory.class.validateRulesyncCommands?.({
      inputRoots: this.inputRoots,
      rulesyncCommands,
      logger: this.logger,
      global: this.global,
    });
    const flattenedPathOrigins = new Map<string, string>();
    const outputPathOrigins = new Map<string, OutputPathOrigin>();

    const toolCommands: ToolCommand[] = [];
    const emittedRulesyncCommands: RulesyncCommand[] = [];
    for (const rulesyncCommand of rulesyncCommands) {
      if (!factory.class.isTargetedByRulesyncCommand(rulesyncCommand)) {
        continue;
      }
      const originalRelativePath = rulesyncCommand.getRelativeFilePath();
      const { maxSubdirectoryDepth } = factory.meta;
      if (
        factory.meta.supportsSubdirectory &&
        maxSubdirectoryDepth !== undefined &&
        subdirectoryDepthOf(originalRelativePath) > maxSubdirectoryDepth
      ) {
        this.logger.warn(
          `Skipping command ${quoteForLog(originalRelativePath)} for ` +
            `'${this.toolTarget}', which only reads commands up to ${maxSubdirectoryDepth} subdirectory level(s) deep.`,
        );
        continue;
      }
      const commandToConvert = factory.meta.supportsSubdirectory
        ? rulesyncCommand
        : this.flattenRelativeFilePath(rulesyncCommand);
      const writeBlockReason = await factory.class.getWriteBlockReason?.({
        rulesyncCommand: commandToConvert,
        global: this.global,
        inputRoots: this.inputRoots,
        outputRoot: this.outputRoot,
        runToolTargets: this.runToolTargets,
      });
      if (writeBlockReason !== undefined && writeBlockReason !== null) {
        // Checked before the collision bookkeeping so a name the tool refuses
        // is not also reported as colliding with itself. The path is quoted
        // and stripped because whoever wrote the repository chose it.
        this.logger.warn(
          `Skipping command ${quoteForLog(originalRelativePath)} for ` +
            `'${this.toolTarget}': ${writeBlockReason}`,
        );
        continue;
      }
      if (!factory.meta.supportsSubdirectory) {
        const flattenedPath = commandToConvert.getRelativeFilePath();
        const firstOrigin = flattenedPathOrigins.get(flattenedPath);
        if (firstOrigin && firstOrigin !== originalRelativePath) {
          if (factory.meta.failOnFlattenCollision) {
            throw new Error(
              `Command path collision detected while flattening for ${this.toolTarget}: "${firstOrigin}" and "${originalRelativePath}" both map to "${flattenedPath}".`,
            );
          }
          this.logger.warn(
            `Command path collision detected while flattening for ${this.toolTarget}: "${firstOrigin}" and "${originalRelativePath}" both map to "${flattenedPath}". Only the last processed command will be used.`,
          );
        } else if (!firstOrigin) {
          flattenedPathOrigins.set(flattenedPath, originalRelativePath);
        }
      }
      const toolCommand = factory.class.fromRulesyncCommand({
        outputRoot: this.outputRoot,
        rulesyncCommand: commandToConvert,
        global: this.global,
        logger: this.logger,
        runToolTargets: this.runToolTargets,
      });
      emittedRulesyncCommands.push(commandToConvert);
      this.addToolCommand({
        enabled: factory.meta.skipOutputPathCollision === true,
        toolCommands,
        outputPathOrigins,
        toolCommand,
        originalPath: originalRelativePath,
        flattenedPath: commandToConvert.getRelativeFilePath(),
        curated: isCuratedRulesyncCommand(rulesyncCommand),
      });
    }

    this.emittedRulesyncCommands = emittedRulesyncCommands;

    const auxiliaryFiles = await factory.class.getAuxiliaryFiles?.({
      toolCommands,
      outputRoot: this.outputRoot,
      global: this.global,
      logger: this.logger,
    });

    const result: ToolFile[] = [...toolCommands];
    if (auxiliaryFiles && auxiliaryFiles.length > 0) {
      result.push(...auxiliaryFiles);
    }

    return result;
  }

  async convertToolFilesToRulesyncFiles(toolFiles: ToolFile[]): Promise<RulesyncFile[]> {
    const toolCommands = toolFiles.filter(
      (file): file is ToolCommand => file instanceof ToolCommand,
    );

    const rulesyncCommands = toolCommands.map((toolCommand) => {
      return toolCommand.toRulesyncCommand({ logger: this.logger });
    });

    return rulesyncCommands;
  }

  private flattenRelativeFilePath(rulesyncCommand: RulesyncCommand): RulesyncCommand {
    const relativeFilePath = rulesyncCommand.getRelativeFilePath();
    const flatPath =
      this.flattenedCommandNaming === "path"
        ? toPosixPath(relativeFilePath).split("/").join("-")
        : basename(relativeFilePath);
    if (flatPath === relativeFilePath) return rulesyncCommand;
    return rulesyncCommand.withRelativeFilePath(flatPath);
  }

  private safeRelativePath(basePath: string, fullPath: string): string {
    const rel = relative(basePath, fullPath);
    checkPathTraversal({ relativePath: rel, intendedRootDir: basePath });
    return rel;
  }

  /**
   * Adds `toolCommand` to `toolCommands`, applying
   * {@link resolveOutputPathCollision} when `enabled`.
   */
  private addToolCommand({
    toolCommands,
    ...params
  }: Omit<Parameters<CommandsProcessor["resolveOutputPathCollision"]>[0], "index"> & {
    toolCommands: ToolCommand[];
  }): void {
    const collision = this.resolveOutputPathCollision({ ...params, index: toolCommands.length });
    if (collision === "skip") {
      return;
    }
    if (typeof collision === "number") {
      toolCommands[collision] = params.toolCommand;
      return;
    }
    toolCommands.push(params.toolCommand);
  }

  /**
   * See `skipOutputPathCollision`: what to do with `toolCommand` when an
   * earlier command of this run (from a different flattened source path)
   * already writes the same tool file. The higher-ranked command wins — a
   * local command beats a curated (`sources`) one, and between two of the
   * same kind the later one (a later input root) wins, as everywhere else.
   * Returns `"skip"` to drop `toolCommand`, the index of the earlier tool
   * command it replaces, or `"keep"` when there is no collision.
   */
  private resolveOutputPathCollision({
    enabled,
    outputPathOrigins,
    toolCommand,
    originalPath,
    flattenedPath,
    curated,
    index,
  }: {
    enabled: boolean;
    outputPathOrigins: Map<string, OutputPathOrigin>;
    toolCommand: ToolCommand;
    originalPath: string;
    flattenedPath: string;
    curated: boolean;
    index: number;
  }): "keep" | "skip" | number {
    if (!enabled) {
      return "keep";
    }
    const outputPath = toolCommand.getRelativePathFromCwd();
    const earlier = outputPathOrigins.get(outputPath);
    if (!earlier) {
      outputPathOrigins.set(outputPath, { originalPath, flattenedPath, curated, index });
      return "keep";
    }
    if (earlier.flattenedPath === flattenedPath) {
      // Already reported by the flatten-collision check.
      return "keep";
    }
    const replacesEarlier = !curated || earlier.curated;
    const [kept, skipped] = replacesEarlier
      ? [originalPath, earlier.originalPath]
      : [earlier.originalPath, originalPath];
    this.logger.warn(
      `Skipping command ${quoteForLog(skipped)} for '${this.toolTarget}': ` +
        `${quoteForLog(kept)} is written to the same ${quoteForLog(outputPath)} and takes ` +
        `precedence; rename one of them to keep both.`,
    );
    if (!replacesEarlier) {
      return "skip";
    }
    outputPathOrigins.set(outputPath, {
      originalPath,
      flattenedPath,
      curated,
      index: earlier.index,
    });
    return earlier.index;
  }

  /**
   * Load rulesync command files from a single source-tree's `commands/` (and
   * `commands/.curated/`) subtree. `sourceTree` is the source tree itself
   * (e.g. `/repo/.rulesync` or `/repo/.rulesync.local`).
   *
   * `commands/.curated/` holds the commands `rulesync install` fetched from
   * declared sources. A local command of the same name takes precedence, as
   * for rules and skills.
   */
  private async loadRulesyncFilesForRoot(sourceTree: string): Promise<RulesyncCommand[]> {
    const treeParent = dirname(sourceTree);
    const treeName = basename(sourceTree);
    const treeCommandsDirPath = join(treeName, COMMANDS_FEATURE_SUBDIR);
    const treeCuratedCommandsDirPath = join(treeName, CURATED_COMMANDS_FEATURE_SUBDIR);
    const basePath = join(sourceTree, COMMANDS_FEATURE_SUBDIR);
    const curatedBasePath = join(sourceTree, CURATED_COMMANDS_FEATURE_SUBDIR);
    // Strict for the same reason as the rules loader: a source directory whose
    // symlink no longer resolves must not glob to nothing and read as "every
    // command was deleted".
    const [baseExists, curatedExists] = await Promise.all([
      directoryExistsStrict(basePath),
      directoryExistsStrict(curatedBasePath),
    ]);
    // The local glob leaves out dot-directories, so `.curated/` is only read
    // through the second glob.
    const [rulesyncCommandPaths, curatedCommandPaths] = await Promise.all([
      baseExists ? findFilesByGlobs("**/*.md", { cwd: basePath }) : [],
      curatedExists ? findFilesByGlobs("**/*.md", { cwd: curatedBasePath }) : [],
    ]);
    const localRelativePaths = rulesyncCommandPaths.map((path) =>
      this.safeRelativePath(basePath, path),
    );
    const curatedRelativePaths = filterCuratedShadowedByLocal({
      localRelativePaths,
      curatedRelativePaths: curatedCommandPaths.map((path) =>
        this.safeRelativePath(curatedBasePath, path),
      ),
      artifactKind: "command",
      entryNoun: "file",
      treeDirPath: treeCommandsDirPath,
      logger: this.logger,
    });

    return await Promise.all([
      ...localRelativePaths.map((relativeFilePath) =>
        RulesyncCommand.fromFile({
          outputRoot: treeParent,
          relativeDirPath: treeCommandsDirPath,
          relativeFilePath,
        }),
      ),
      ...curatedRelativePaths.map(async (relativeFilePath) =>
        this.withCanonicalFrontmatterOnly(
          await RulesyncCommand.fromFile({
            outputRoot: treeParent,
            relativeDirPath: treeCuratedCommandsDirPath,
            relativeFilePath,
          }),
        ),
      ),
    ]);
  }

  /**
   * A command fetched from a declared source, keeping only the canonical,
   * tool-neutral frontmatter fields and dropping every tool section, since
   * those are copied into the generated files and can grant tools,
   * permissions, hooks or MCP servers. A local command of the same name keeps
   * its tool-specific settings.
   */
  private withCanonicalFrontmatterOnly(command: RulesyncCommand): RulesyncCommand {
    const { frontmatter, droppedKeys } = keepCuratedFrontmatterKeys({
      frontmatter: command.getFrontmatter(),
      allowedKeys: CURATED_COMMAND_FRONTMATTER_KEYS,
    });
    if (droppedKeys.length === 0) {
      return command;
    }
    this.logger.warn(
      `Dropped frontmatter from source-installed command ${quoteForLog(join(command.getRelativeDirPath(), command.getRelativeFilePath()))}: ${droppedKeys.map(stripControlCharacters).join(", ")}. A command installed from a source keeps only these frontmatter fields: ${CURATED_COMMAND_FRONTMATTER_KEYS.join(", ")}. It cannot grant tools, permissions, hooks or MCP servers; copy it into .rulesync/ locally to keep tool-specific settings.`,
    );
    return new RulesyncCommand({
      outputRoot: command.getOutputRoot(),
      relativeDirPath: command.getRelativeDirPath(),
      relativeFilePath: command.getRelativeFilePath(),
      frontmatter,
      body: command.getBody(),
    });
  }

  /**
   * Implementation of abstract method from FeatureProcessor
   * Load and parse rulesync command files from every configured input root's
   * `.rulesync/commands/` directory, merging by relative path so a command
   * with the same target path from a later root replaces the earlier root's
   * copy.
   */
  async loadRulesyncFiles(): Promise<RulesyncFile[]> {
    const perRoot = await Promise.all(
      this.inputRoots.map((root) => this.loadRulesyncFilesForRoot(root)),
    );

    const rulesyncCommands = mergeByCaseInsensitiveIdentity({
      perRoot,
      identity: (command) => command.getRelativeFilePath(),
      artifactName: "command",
      logger: this.logger,
    });

    this.logger.debug(`Successfully loaded ${rulesyncCommands.length} rulesync commands`);

    return rulesyncCommands;
  }

  /**
   * Whether {@link loadToolFiles} must not scan the tool's output tree at all.
   * `skipToolFileScan` targets never scan it, `skipGlobalToolFileScan` targets
   * not in global scope and `skipProjectToolFileScan` targets not in project
   * scope; a `committedOutput` target is not swept (see
   * `skipsCommittedOutputSweep`).
   */
  private skipsToolFileScan({
    factory,
    forDeletion,
  }: {
    factory: ToolCommandFactory;
    forDeletion: boolean;
  }): boolean {
    if (factory.meta.skipToolFileScan) return true;
    if (factory.meta.skipGlobalToolFileScan && this.global) return true;
    if (factory.meta.skipProjectToolFileScan && !this.global) return true;
    return skipsCommittedOutputSweep({ meta: factory.meta, global: this.global, forDeletion });
  }

  /** See the factory's `loadOrphanSkillFiles`. */
  private async loadOrphanSkillFiles(factory: ToolCommandFactory): Promise<ToolCommand[]> {
    const files = await factory.class.loadOrphanSkillFiles?.({
      outputRoot: this.outputRoot,
      inputRoots: this.inputRoots,
      global: this.global,
    });
    return files ?? [];
  }

  /** See the factory's `selectDeletableFiles`. */
  private async selectDeletableFiles({
    factory,
    candidates,
  }: {
    factory: ToolCommandFactory;
    candidates: ToolCommand[];
  }): Promise<ToolCommand[]> {
    const selected = await factory.class.selectDeletableFiles?.({
      toolCommands: candidates,
      rulesyncCommands: this.emittedRulesyncCommands,
      outputRoot: this.outputRoot,
      logger: this.logger,
    });
    return selected ?? candidates;
  }

  /**
   * Implementation of abstract method from FeatureProcessor
   * Load tool-specific command configurations and parse them into ToolCommand instances
   */
  async loadToolFiles({
    forDeletion = false,
  }: {
    forDeletion?: boolean;
  } = {}): Promise<ToolFile[]> {
    const factory = this.getFactory(this.toolTarget);
    const orphanSkillFiles = forDeletion ? await this.loadOrphanSkillFiles(factory) : [];
    if (this.skipsToolFileScan({ factory, forDeletion })) {
      return orphanSkillFiles;
    }
    const paths = factory.class.getSettablePaths({ global: this.global });

    const outputRootFull = join(this.outputRoot, paths.relativeDirPath);
    // Never follow a symlink while collecting deletion candidates: a
    // `.augment/commands/team -> ../../shared-prompts` link would otherwise put
    // files outside the project on the orphan list. Matches the subagents,
    // skills and rules processors.
    const commandFilePaths = await findFilesByGlobs(toolCommandGlobs(factory.meta), {
      cwd: outputRootFull,
      followSymbolicLinks: !forDeletion,
    });

    if (forDeletion) {
      const candidates = commandFilePaths
        .map((path) =>
          factory.class.forDeletion({
            outputRoot: this.outputRoot,
            relativeDirPath: paths.relativeDirPath,
            relativeFilePath: this.safeRelativePath(outputRootFull, path),
            global: this.global,
          }),
        )
        .filter((cmd) => cmd.isDeletable());
      const toolCommands = await this.selectDeletableFiles({ factory, candidates });

      const hasOwnershipGuard = factory.class.canDeleteAuxiliaryFiles !== undefined;
      const canDelete =
        !hasOwnershipGuard ||
        (await factory.class.canDeleteAuxiliaryFiles?.({
          outputRoot: this.outputRoot,
          global: this.global,
        })) === true;
      if (!canDelete) return [];
      const auxiliaryFiles = await factory.class.getAuxiliaryFiles?.({
        toolCommands,
        outputRoot: this.outputRoot,
        global: this.global,
        forDeletion: true,
        logger: this.logger,
      });

      this.logger.debug(
        `Successfully loaded ${toolCommands.length} ${paths.relativeDirPath} commands`,
      );
      return [...toolCommands, ...orphanSkillFiles, ...(auxiliaryFiles ?? [])].filter((file) =>
        file.isDeletable(),
      );
    }

    const toolCommands = (
      await Promise.all(
        commandFilePaths.map((path) =>
          factory.class.fromFile({
            outputRoot: this.outputRoot,
            relativeFilePath: this.safeRelativePath(outputRootFull, path),
            global: this.global,
          }),
        ),
      )
    ).filter((command) => factory.class.isImportable?.(command) ?? true);

    // Import-only: merge in commands defined outside the standalone-file layout
    // (e.g. OpenCode's inline `command` block in `opencode.json`). A standalone
    // Markdown file with the same relative path takes precedence.
    if (factory.class.loadAdditionalImportFiles) {
      // `matchAdditionalImportsByBasename` tools also compare basenames: a
      // command this tool namespaces by directory (`git/commit.md`) can be the
      // same command another writer put in the shared root flattened
      // (`commit.md`), and importing both would quietly double the user's set.
      // Tools whose secondary source is an inline block (OpenCode) must not do
      // this — there, a nested file and a same-named inline entry really are
      // two commands.
      const matchByBasename = factory.meta.matchAdditionalImportsByBasename === true;
      // Only a *flat* secondary command can be the flattened twin of a nested
      // one. Matching a nested secondary by basename would drop a real command:
      // `.agents/commands/docs/commit.md` is `/docs:commit`, not a copy of
      // `/git:commit`.
      const keysOf = (command: ToolCommand, flatOnly = false): string[] => {
        const key = command.getRelativeFilePath();
        if (!matchByBasename || (flatOnly && dirname(key) !== ".")) {
          return [key];
        }
        return [key, basename(key)];
      };
      // Keys are compared case-insensitively: every command is written back
      // into the one `.rulesync/commands/` tree, where `commit.md` and
      // `Commit.md` are a single file on macOS and Windows, so a secondary
      // copy that differs only in case would overwrite the primary one instead
      // of yielding to it. The primary root's own keys are registered first so
      // it keeps precedence.
      const claimedKeys = new ClaimedIdentities();
      const primarySource = paths.relativeDirPath;
      const secondarySource = "a secondary source";
      for (const command of toolCommands) {
        for (const candidate of keysOf(command)) {
          claimedKeys.claim({ identity: candidate, source: primarySource });
        }
      }
      const additionalCommands = await factory.class.loadAdditionalImportFiles({
        outputRoot: this.outputRoot,
        global: this.global,
        logger: this.logger,
      });
      for (const command of additionalCommands) {
        const key = command.getRelativeFilePath();
        // A flat command's own key already equals its basename, so
        // `keysOf(command, true)` would otherwise yield the same candidate
        // twice; claiming it once and then checking the second copy against
        // the claim it just made would report a collision with itself.
        const collision = [...new Set(keysOf(command, true))]
          .map((candidate) => {
            const claimed = claimedKeys.claim({ identity: candidate, source: secondarySource });
            return claimed === null ? undefined : { candidate, claimed };
          })
          .find((hit) => hit !== undefined);
        if (collision) {
          const { candidate, claimed } = collision;
          if (claimed.spelling === candidate) {
            this.logger.warn(
              `Duplicate ${this.toolTarget} command "${stripControlCharacters(key)}" from ` +
                `${secondarySource}; keeping the one already loaded.`,
            );
          } else {
            // The dropped copy is not the one the user would search for by
            // name, and on a case-sensitive filesystem — where the two really
            // are separate commands — this is the only sign one was dropped.
            this.logger.warn(
              `Case-insensitive ${this.toolTarget} command collision: "${stripControlCharacters(claimed.spelling)}" and ` +
                `"${stripControlCharacters(candidate)}" resolve to the same command file. Keeping "${stripControlCharacters(claimed.spelling)}" ` +
                `from ${claimed.source === secondarySource ? "earlier in the same source" : `the higher-precedence ${claimed.source}`} ` +
                `and ignoring "${stripControlCharacters(key)}" from ${secondarySource}, which is not imported.`,
            );
          }
          continue;
        }
        for (const candidate of keysOf(command)) {
          claimedKeys.claim({ identity: candidate, source: secondarySource });
        }
        toolCommands.push(command);
      }
    }

    this.logger.debug(
      `Successfully loaded ${toolCommands.length} ${paths.relativeDirPath} commands`,
    );
    return toolCommands;
  }

  override async removeOrphanAiFiles(
    candidateFiles: AiFile[],
    generatedFiles: AiFile[],
  ): Promise<number> {
    const factory = this.getFactory(this.toolTarget);
    const existingFiles = factory.class.rejectPartlyClaimedDirs?.(candidateFiles) ?? candidateFiles;
    const blockingIndexPath = await factory.class.findIndexBlockingOrphanSweep?.({
      outputRoot: this.outputRoot,
      global: this.global,
      logger: this.logger,
      existingFiles,
      generatedFiles,
    });
    if (blockingIndexPath !== undefined) {
      this.sweepWrites.refusedPaths.push(displayPath({ filePath: blockingIndexPath }));
      return 0;
    }
    const removedBefore = this.getRemovedPaths().length;
    const changedCount = await super.removeOrphanAiFiles(existingFiles, generatedFiles);
    const auxiliaryWrites = await factory.class.afterOrphanSweep?.({
      outputRoot: this.outputRoot,
      global: this.global,
      dryRun: this.dryRun,
      logger: this.logger,
      existingFiles,
      generatedFiles,
      removedPaths: this.getRemovedPaths().slice(removedBefore),
    });
    if (auxiliaryWrites === undefined) return changedCount;
    this.sweepWrites.paths.push(...auxiliaryWrites.paths);
    this.sweepWrites.keyOperations.push(...auxiliaryWrites.keyOperations);
    return changedCount + auxiliaryWrites.paths.length;
  }

  /**
   * Implementation of abstract method from FeatureProcessor
   * Return the tool targets that this processor supports
   */
  static getToolTargets({
    global = false,
    includeSimulated = false,
  }: {
    global?: boolean;
    includeSimulated?: boolean;
  } = {}): ToolTarget[] {
    if (global) {
      return [...commandsProcessorToolTargetsGlobal];
    }
    if (!includeSimulated) {
      return commandsProcessorToolTargets.filter(
        (target) => !commandsProcessorToolTargetsSimulated.includes(target),
      );
    }
    return [...commandsProcessorToolTargets];
  }

  static getToolTargetsSimulated(): ToolTarget[] {
    return [...commandsProcessorToolTargetsSimulated];
  }

  /**
   * Convention section describing how simulated custom slash commands are invoked,
   * embedded into a tool's root rule (e.g. AGENTS.md) by the rules feature.
   *
   * The section's fixed prose is wrapped at 80 columns (markdownlint's MD013
   * default), and its paths use forward slashes on every platform.
   */
  static getSimulatedConventionSection(): string {
    return `## Simulated Custom Slash Commands

Custom slash commands allow you to define frequently-used prompts as Markdown
files that you can execute.

### Syntax

Users can use the following syntax to invoke a custom command.

\`\`\`txt
s/<command> [arguments]
\`\`\`

This syntax employs a double slash (\`s/\`) to prevent conflicts with built-in
slash commands. The \`s\` in \`s/\` stands for *simulate*. Because custom slash
commands are not built-in, this syntax provides a pseudo way to invoke them.

When users call a custom slash command, you have to look for the markdown file,
\`${toPosixPath(join(RULESYNC_COMMANDS_RELATIVE_DIR_PATH, "{command}.md"))}\` (or, for a command installed from a declared
source, \`${toPosixPath(join(RULESYNC_CURATED_COMMANDS_RELATIVE_DIR_PATH, "{command}.md"))}\`), then execute the contents
of that file as the block of operations.`;
  }

  /**
   * Get the factory for a specific tool target.
   * This is a static version of the internal getFactory for external use.
   * @param target - The tool target. Must be a valid CommandsProcessorToolTarget.
   * @returns The factory for the target, or undefined if not found.
   */
  static getFactory(target: ToolTarget): ToolCommandFactory | undefined {
    // Validate that target is supported
    const result = v.safeParse(CommandsProcessorToolTargetSchema, target);
    if (!result.success) {
      return undefined;
    }
    return toolCommandFactories.get(result.data);
  }
}
