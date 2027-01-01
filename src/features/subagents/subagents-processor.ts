import { basename, dirname, join, relative } from "node:path";

import { AMP_SUBAGENTS_FILE_NAME } from "../../constants/amp-paths.js";
import { POOL_SETTINGS_FILE_NAME } from "../../constants/pool-paths.js";
import {
  CURATED_SUBAGENTS_FEATURE_SUBDIR,
  RULESYNC_CURATED_SUBAGENTS_RELATIVE_DIR_PATH,
  RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH,
  SUBAGENTS_FEATURE_SUBDIR,
} from "../../constants/rulesync-paths.js";
import {
  caseFoldIdentity,
  ClaimedIdentities,
  FeatureProcessor,
  filterCuratedShadowedByLocal,
  mergeByCaseInsensitiveIdentity,
} from "../../types/feature-processor.js";
import { RulesyncFile } from "../../types/rulesync-file.js";
import { ToolFile } from "../../types/tool-file.js";
import { subagentsProcessorToolTargetTuple } from "../../types/tool-target-tuples.js";
import type { ToolTarget } from "../../types/tool-targets.js";
import { quoteForLog, stripControlCharacters } from "../../utils/control-characters.js";
import {
  CURATED_SUBAGENT_FRONTMATTER_KEYS,
  keepCuratedFrontmatterKeys,
} from "../../utils/curated-frontmatter.js";
import { formatError } from "../../utils/error.js";
import {
  assertWritablePathInsideRoot,
  directoryExists,
  directoryExistsStrict,
  findFilesByGlobs,
  isFileSystemError,
  splitPathSegments,
  subdirectoryDepthOf,
  toPosixPath,
} from "../../utils/file.js";
import { MissingFrontmatterError } from "../../utils/frontmatter.js";
import type { Logger } from "../../utils/logger.js";
import { loadEachToolFile } from "../../utils/tool-load-failure.js";
import * as v from "../../utils/valibot.js";
import { skipsCommittedOutputSweep } from "../shared/committed-output.js";
import { AgentsmdSubagent } from "./agentsmd-subagent.js";
import { AiderdeskSubagent } from "./aiderdesk-subagent.js";
import { AmpSubagent } from "./amp-subagent.js";
import { AntigravityCliSubagent } from "./antigravity-cli-subagent.js";
import { AntigravityIdeSubagent } from "./antigravity-ide-subagent.js";
import { AntigravityPluginSubagent } from "./antigravity-plugin-subagent.js";
import { AugmentcodePluginSubagent } from "./augmentcode-plugin-subagent.js";
import { AugmentcodeSubagent } from "./augmentcode-subagent.js";
import { BobSubagent } from "./bob-subagent.js";
import { ClaudecodePluginSubagent } from "./claudecode-plugin-subagent.js";
import { ClaudecodeSubagent } from "./claudecode-subagent.js";
import { ClineSubagent } from "./cline-subagent.js";
import { CodebuddySubagent } from "./codebuddy-subagent.js";
import { CodewhaleSubagent } from "./codewhale-subagent.js";
import { CodexCliSubagent } from "./codexcli-subagent.js";
import { CommandcodeSubagent } from "./commandcode-subagent.js";
import { CopilotSubagent } from "./copilot-subagent.js";
import { CopilotcliPluginSubagent } from "./copilotcli-plugin-subagent.js";
import { CopilotcliSubagent } from "./copilotcli-subagent.js";
import { CortexcodeSubagent } from "./cortexcode-subagent.js";
import { CursorSubagent } from "./cursor-subagent.js";
import { DeepagentsSubagent } from "./deepagents-subagent.js";
import { DeepcodeSubagent } from "./deepcode-subagent.js";
import { DevinPluginSubagent } from "./devin-plugin-subagent.js";
import { DevinSubagent } from "./devin-subagent.js";
import { FactorydroidSubagent } from "./factorydroid-subagent.js";
import { FxSubagent } from "./fx-subagent.js";
import { GajaecodeSubagent } from "./gajaecode-subagent.js";
import { GitlabduoSubagent, GITLABDUO_MAX_SUBAGENTS } from "./gitlabduo-subagent.js";
import { GooseSubagent } from "./goose-subagent.js";
import { GrokbuildSubagent } from "./grokbuild-subagent.js";
import { HermesagentSubagent } from "./hermesagent-subagent.js";
import { JunieSubagent } from "./junie-subagent.js";
import { KiloSubagent } from "./kilo-subagent.js";
import { KimchiSubagent } from "./kimchi-subagent.js";
import { KimiCodePluginSubagent } from "./kimi-code-plugin-subagent.js";
import { KimiCodeSubagent } from "./kimi-code-subagent.js";
import { KiroCliSubagent } from "./kiro-cli-subagent.js";
import { KiroIdeSubagent } from "./kiro-ide-subagent.js";
import { KiroSubagent } from "./kiro-subagent.js";
import { LettacodeSubagent } from "./lettacode-subagent.js";
import { MimocodeSubagent } from "./mimocode-subagent.js";
import { MusecodeSubagent } from "./musecode-subagent.js";
import { OmpSubagent } from "./omp-subagent.js";
import { OpenbitfunSubagent } from "./openbitfun-subagent.js";
import { OpenCodeSubagent } from "./opencode-subagent.js";
import { Opencodev1Subagent } from "./opencodev1-subagent.js";
import { OpenhandsSubagent } from "./openhands-subagent.js";
import { PoolSubagent } from "./pool-subagent.js";
import { QoderSubagent } from "./qoder-subagent.js";
import { QodercnSubagent } from "./qodercn-subagent.js";
import { QwencodeSubagent } from "./qwencode-subagent.js";
import { ReasonixSubagent } from "./reasonix-subagent.js";
import { RooSubagent } from "./roo-subagent.js";
import { RovoSubagent } from "./rovo-subagent.js";
import { RovodevSubagent } from "./rovodev-subagent.js";
import { RulesyncSubagent } from "./rulesync-subagent.js";
import { SimulatedSubagent } from "./simulated-subagent.js";
import { TabnineSubagent } from "./tabnine-subagent.js";
import { TaktSubagent } from "./takt-subagent.js";
import { TheiaSubagent } from "./theia-subagent.js";
import {
  ToolSubagent,
  ToolSubagentForDeletionParams,
  ToolSubagentFromFileParams,
  ToolSubagentFromRulesyncSubagentParams,
  ToolSubagentSettablePaths,
} from "./tool-subagent.js";
import { TraeSubagent } from "./trae-subagent.js";
import { VibePluginSubagent } from "./vibe-plugin-subagent.js";
import { VibeSubagent } from "./vibe-subagent.js";
import { WarpfactorySubagent } from "./warpfactory-subagent.js";
import { XumSubagent } from "./xum-subagent.js";
import { ZcodePluginSubagent } from "./zcode-plugin-subagent.js";
import { ZcodeSubagent } from "./zcode-subagent.js";
import { ZeroSubagent } from "./zero-subagent.js";
import { ZoocodeSubagent } from "./zoocode-subagent.js";

/**
 * Factory entry for each tool subagent class.
 * Stores the class reference and metadata for a tool.
 */
type ToolSubagentFactory = {
  class: {
    isTargetedByRulesyncSubagent(rulesyncSubagent: RulesyncSubagent): boolean;
    fromRulesyncSubagent(params: ToolSubagentFromRulesyncSubagentParams): ToolSubagent;
    /**
     * Optional aggregation hook. Tools whose native format collapses N subagents
     * into a single shared file (e.g. Roo's `.roomodes`) implement this to emit
     * one tool file holding every targeted subagent. When absent, the processor
     * falls back to mapping each rulesync subagent independently.
     */
    fromRulesyncSubagents?(params: {
      outputRoot?: string;
      rulesyncSubagents: RulesyncSubagent[];
      global?: boolean;
      logger?: Logger;
    }): ToolSubagent | ToolSubagent[] | Promise<ToolSubagent | ToolSubagent[]>;
    fromFile(params: ToolSubagentFromFileParams): Promise<ToolSubagent>;
    forDeletion(params: ToolSubagentForDeletionParams): ToolSubagent;
    getSettablePaths(options?: { global?: boolean }): ToolSubagentSettablePaths;
    /**
     * Optional import-only hook: load extra subagents that are not discoverable
     * as standalone files (e.g. OpenCode agents defined inline in
     * `opencode.json`). Invoked by {@link loadToolFiles} for the import
     * direction only, never for orphan deletion.
     */
    loadAdditionalImportFiles?(params: {
      outputRoot: string;
      global: boolean;
      logger?: Logger;
    }): Promise<ToolSubagent[]>;
    /**
     * Optional generation-time check for files already beside the generated
     * ones that the tool would read as conflicting agents (e.g. a hand-written
     * Codewhale Markdown profile sharing an id with a generated TOML profile).
     * It only warns; every generated file is still written.
     */
    warnAboutConflictingFiles?(params: {
      toolSubagents: readonly ToolSubagent[];
      logger?: Logger;
    }): Promise<void>;
    /**
     * Optional content-aware ownership filter for tools whose subagent files
     * share a directory with another feature's output (e.g. Reasonix subagent
     * profiles living in `.reasonix/skills/` next to regular skills). When
     * present, {@link SubagentsProcessor.loadToolFiles} calls it for every
     * discovered file — for both import and orphan-deletion enumeration — and
     * skips files it returns false for.
     */
    isFileOwned?(params: {
      outputRoot: string;
      relativeDirPath: string;
      relativeFilePath: string;
      /** True when enumerating orphans for deletion rather than importing. */
      forDeletion?: boolean;
      /** Receives a warning when a file is left out of an import. */
      logger?: Logger;
    }): Promise<boolean>;
  };
  meta: {
    /** Whether the tool supports project-level subagents */
    supportsProject: boolean;
    /** Whether the tool supports simulated subagents (embedded in rules) */
    supportsSimulated: boolean;
    /** Whether the tool supports global (user-level) subagents */
    supportsGlobal: boolean;
    /**
     * Whether the tool's subagent files can be imported back. Defaults to
     * true; generated code that cannot be parsed (Amp's TypeScript plugin)
     * sets it to false so import and convert skip the target.
     */
    supportsImport?: boolean;
    /**
     * Whether `fromRulesyncSubagents` is invoked even when no rulesync subagent
     * targets the tool. Set by aggregating tools whose file is a shared config
     * the tool keeps for other purposes (Pool's `settings.yaml`): the empty
     * aggregate then retracts the agents rulesync generated earlier, which
     * orphan deletion cannot do because the file itself is never deleted.
     * Tools whose aggregate file is theirs alone (Roo's `.roomodes`) leave it
     * unset and rely on orphan deletion instead.
     */
    emitsEmptyAggregate?: boolean;
    /**
     * File pattern for import (e.g., "*.md", "*.json").
     *
     * A glob, not a filesystem path, so multi-segment patterns are spelled with
     * `/` literally rather than joined with `node:path`'s `join`: on Windows
     * `join` would separate the segments with a backslash, which only works by
     * accident because `findFilesByGlobs` rewrites backslashes.
     *
     * Several patterns cover a bounded nesting depth (Junie's `*.md` plus
     * `*\/*.md`), which a single `**` glob would overshoot.
     */
    filePattern: string | string[];
    /**
     * Patterns that replace {@link filePattern} for import only, for a tool
     * that reads more layouts than Rulesync writes (e.g. Devin's flat
     * `<name>.md` beside the `<name>/AGENT.md` Rulesync emits). Orphan deletion
     * keeps using `filePattern`, so files in a layout Rulesync never writes are
     * left alone.
     */
    importFilePatterns?: string[];
    /** Markdown in this directory may not be an agent; leave invalid files out of imports and orphan sweeps. */
    skipInvalidFiles?: boolean;
    /**
     * Like {@link skipInvalidFiles}, but for import only: orphan deletion still
     * sweeps every file matching `filePattern`, parseable or not.
     */
    skipInvalidImportFiles?: boolean;
    /**
     * The tool discovers agents in subdirectories, so a nested rulesync source
     * such as `review/security.md` keeps its path. Targets without this flag
     * only read a flat directory and skip nested sources with a warning.
     */
    supportsNestedPaths?: boolean;
    /**
     * With {@link supportsNestedPaths}, the deepest directory level the tool
     * reads: `1` means `<dir>/<name>.md` but not `<dir>/<sub>/<name>.md`
     * (Junie reads only immediate subdirectories). Deeper rulesync sources are
     * skipped with a warning. Unset means no limit.
     */
    maxNestingDepth?: number;
    /**
     * For a tool without {@link supportsNestedPaths} that still gives one
     * nested shape a meaning of its own (Warp Factories' `@<alias>/<name>.md`
     * overrides): whether a nested source path has exactly that shape. Every
     * other nested source is skipped with a warning that names `shape`.
     */
    nestedPathException?: { shape: string; matches: (relativeFilePath: string) => boolean };
    /**
     * Top-level subdirectories the tool does not read as agents (Junie skips
     * `skills/`, which is the shared Agent Skills tree in `.agents/`). Sources
     * under them are skipped on generation with a warning, and files under
     * them are left out of imports and orphan sweeps.
     */
    excludedSubdirectories?: string[];
    /**
     * Import pattern for the import-only discovery roots (`importDirPaths`),
     * replacing the canonical root's patterns there. Junie reads one nested
     * level in the shared `.agents/` root too, but that root also holds other
     * tools' trees (`.agents/commands/`, `.agents/workflows/`, ...), so it is
     * imported flat: only `.junie/agents/` is read one level deep.
     */
    importOnlyRootFilePattern?: string;
    /**
     * The tool reads its subagents from the committed repository (Warp
     * Factories' `factory/workers/`), so the project directory is a committed
     * output: the gitignore derivation skips it, and the `--delete` orphan
     * sweep leaves it alone at project scope, because it routinely holds
     * hand-written subagents that no `.rulesync/subagents/` source accounts
     * for, and nothing on disk tells them apart from one rulesync generated
     * earlier. Generation still overwrites the files it emits; a stale
     * generated one has to be removed by hand.
     */
    committedOutput?: boolean;
    /**
     * How the tool's subagent format departs from the usual "a subagent may use
     * every tool unless its file limits them". Read by `rulesync doctor`, which
     * reports tool limits a subagent sets for one target only:
     *
     * - `"unsupported"`: the format has no field that limits a subagent's tools
     *   (or rulesync cannot write one), so no limit can be set for the target.
     * - `"opt-in"`: a subagent gets no tools or read-only ones by default, and
     *   more only when its file lists them. A file without a list is therefore
     *   not wider than the others, and a list is no sign that the author meant
     *   to limit the subagent.
     */
    toolLimits?: "unsupported" | "opt-in";
    /**
     * The most subagents the tool loads before it refuses to start. When a run
     * targets more than this, the processor warns; every file is still written.
     */
    maxSubagents?: number;
  };
};

/** The top-level directory of a nested relative path, or `undefined` for a flat one. */
function topLevelDirOf(relativeFilePath: string): string | undefined {
  const segments = splitPathSegments(relativeFilePath);
  return segments.length > 1 ? segments[0] : undefined;
}

/**
 * The globs import scans for a tool: its import-only patterns when it reads
 * more layouts than Rulesync writes, otherwise the generation pattern.
 */
function importFilePatternsOf(meta: ToolSubagentFactory["meta"]): string | string[] {
  return meta.importFilePatterns ?? meta.filePattern;
}

/**
 * The globs one discovery root is scanned with: the generation pattern for the
 * orphan sweep, otherwise the import patterns, or, for an import-only root,
 * {@link ToolSubagentFactory} `importOnlyRootFilePattern` when the tool sets it.
 */
function rootFilePatternsOf(
  meta: ToolSubagentFactory["meta"],
  { forDeletion, canonical }: { forDeletion: boolean; canonical: boolean },
): string | string[] {
  if (forDeletion) return meta.filePattern;
  if (!canonical && meta.importOnlyRootFilePattern !== undefined) {
    return meta.importOnlyRootFilePattern;
  }
  return importFilePatternsOf(meta);
}

/** `findFilesByGlobs` options that leave a tool's excluded subdirectories out of a scan. */
function excludedSubdirectoryIgnoreOf(meta: ToolSubagentFactory["meta"]): { ignore?: string[] } {
  const dirs = meta.excludedSubdirectories;
  return dirs === undefined ? {} : { ignore: dirs.map((dir) => `${dir}/**`) };
}

/** Whether unparseable files are left out of this import or orphan sweep. */
function skipsInvalidFiles(meta: ToolSubagentFactory["meta"], forDeletion: boolean): boolean {
  return meta.skipInvalidFiles === true || (!forDeletion && meta.skipInvalidImportFiles === true);
}

/**
 * Supported tool targets for SubagentsProcessor.
 * Using a tuple to preserve order for consistent iteration.
 */

export type SubagentsProcessorToolTarget = (typeof subagentsProcessorToolTargetTuple)[number];

// Schema for runtime validation
export const SubagentsProcessorToolTargetSchema = v.picklist(subagentsProcessorToolTargetTuple);

/**
 * Factory Map mapping tool targets to their subagent factories.
 * Using Map to preserve insertion order for consistent iteration.
 */
export const toolSubagentFactories = new Map<SubagentsProcessorToolTarget, ToolSubagentFactory>([
  [
    "agentsmd",
    {
      class: AgentsmdSubagent,
      meta: {
        supportsProject: true,
        supportsSimulated: true,
        supportsGlobal: false,
        filePattern: "*.md",
      },
    },
  ],
  [
    "aiderdesk",
    {
      // AiderDesk delegates to agent profiles with `subagent.enabled: true`,
      // one `.aider-desk/agents/<name>/config.json` each. Project only: the
      // global `~/.aider-desk/agents/` holds AiderDesk's built-in profiles,
      // which an orphan sweep would delete.
      // https://github.com/magiksoft/aider-desk/blob/main/docs-site/docs/agent-mode/subagents.md
      class: AiderdeskSubagent,
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: false,
        filePattern: "*/config.json",
        // Profiles that are not enabled as subagents are the user's own: left
        // out of import and of the orphan sweep.
        skipInvalidFiles: true,
      },
    },
  ],
  [
    "amp",
    {
      // Amp has no declarative subagent file: custom agents are created with
      // `amp.createAgent` in a TypeScript plugin and exposed to the main agent
      // through `amp.registerTool`. rulesync aggregates every targeted subagent
      // into a rulesync-owned `rulesync-subagents.ts` plugin in `.amp/plugins/`
      // (project) or `~/.config/amp/plugins/` (global), which cannot be
      // imported back.
      // https://ampcode.com/docs/plugin-api
      class: AmpSubagent,
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: true,
        supportsImport: false,
        filePattern: AMP_SUBAGENTS_FILE_NAME,
      },
    },
  ],
  [
    "antigravity-cli",
    {
      // Antigravity custom agents (CLI v1.1.6+) are Markdown files with YAML
      // frontmatter under `.agents/agents/` (project) and the shared
      // `~/.gemini/config/agents/` (global).
      // https://antigravity.google/docs/subagents
      class: AntigravityCliSubagent,
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: true,
        filePattern: "*.md",
      },
    },
  ],
  [
    "antigravity-ide",
    {
      class: AntigravityIdeSubagent,
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: true,
        filePattern: "*.md",
      },
    },
  ],
  [
    "antigravity-plugin",
    {
      // Plugin bundles ship agents in `<plugin_name>/agents/`; bundles are a
      // project-scope artifact the user stages globally themselves.
      // https://antigravity.google/docs/cli/plugins
      class: AntigravityPluginSubagent,
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: false,
        filePattern: "*.md",
      },
    },
  ],
  [
    "augmentcode",
    {
      // AugmentCode (Auggie CLI) subagents are native Markdown files under
      // .augment/agents/ (project) and ~/.augment/agents/ (global).
      // https://docs.augmentcode.com/cli/subagents
      class: AugmentcodeSubagent,
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: true,
        filePattern: "*.md",
      },
    },
  ],
  [
    "augmentcode-plugin",
    {
      // `<plugin>/agents/*.md`. https://docs.augmentcode.com/cli/plugins
      class: AugmentcodePluginSubagent,
      meta: {
        // Auggie ignores `tools` and `disabled_tools` in a plugin agent.
        // https://docs.augmentcode.com/cli/plugins
        toolLimits: "unsupported",
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: false,
        filePattern: "*.md",
      },
    },
  ],
  [
    "bob",
    {
      // IBM Bob has no file-based subagents, but reads custom modes from the
      // aggregated `.bob/custom_modes.yaml` (project) /
      // `~/.bob/settings/custom_modes.yaml` (global), Roo's `customModes` YAML.
      // rulesync collapses every targeted subagent into that file.
      // https://bob.ibm.com/docs/ide/configuration/custom-modes
      class: BobSubagent,
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: true,
        filePattern: "custom_modes.yaml",
      },
    },
  ],
  [
    "claudecode",
    {
      class: ClaudecodeSubagent,
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: true,
        filePattern: "**/*.md",
        supportsNestedPaths: true,
        skipInvalidFiles: true,
      },
    },
  ],
  [
    "claudecode-plugin",
    {
      class: ClaudecodePluginSubagent,
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: false,
        filePattern: "*.md",
      },
    },
  ],
  [
    "claudecode-legacy",
    {
      class: ClaudecodeSubagent,
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: true,
        filePattern: "**/*.md",
        supportsNestedPaths: true,
        skipInvalidFiles: true,
      },
    },
  ],
  [
    "cline",
    {
      // Cline file-based agents are YAML files (`<name>.yaml`) with a YAML
      // frontmatter block (`name`/`description`) and a system prompt body,
      // stored under `.cline/agents/` (project) and `~/.cline/agents/` (global).
      // https://github.com/cline/cline/blob/main/apps/vscode/src/core/task/tools/subagent/AgentConfigLoader.ts
      class: ClineSubagent,
      // isYamlFile() upstream accepts .yml alongside .yaml, so import scans both.
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: true,
        filePattern: "*.{yaml,yml}",
      },
    },
  ],
  [
    "codebuddy",
    {
      // CodeBuddy Code subagents are Markdown files with YAML frontmatter
      // under `.codebuddy/agents/` (project) and `~/.codebuddy/agents/`
      // (global). https://www.codebuddy.ai/docs/cli/sub-agents
      class: CodebuddySubagent,
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: true,
        filePattern: "*.md",
      },
    },
  ],
  [
    "codewhale",
    {
      // Codewhale reads TOML agent profiles from .codewhale/agents/ (project)
      // and ~/.codewhale/agents/ (user), and since v0.10.5 Markdown profiles
      // with YAML frontmatter beside them. Rulesync writes TOML; import reads
      // both, and orphan deletion stays on the TOML files rulesync writes.
      // https://github.com/codewhale-hq/Codewhale/blob/v0.10.5/docs/SUBAGENTS.md
      class: CodewhaleSubagent,
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: true,
        filePattern: "*.toml",
        importFilePatterns: ["*.toml", "*.md"],
      },
    },
  ],
  [
    "codexcli",
    {
      class: CodexCliSubagent,
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: true,
        filePattern: "*.toml",
      },
    },
  ],
  [
    "commandcode",
    {
      class: CommandcodeSubagent,
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: true,
        filePattern: "*.md",
      },
    },
  ],
  [
    "copilot",
    {
      class: CopilotSubagent,
      // VS Code Copilot custom agents support both project (.github/agents/) and
      // user-profile/global (~/.copilot/agents/) scopes.
      // Reference: https://code.visualstudio.com/docs/copilot/agents/custom-agents
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: true,
        filePattern: "*.md",
      },
    },
  ],
  [
    "copilotcli",
    {
      class: CopilotcliSubagent,
      // Copilot CLI custom agents support both project (.github/agents/) and
      // user/global (~/.copilot/agents/) scopes natively.
      // Reference: https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/create-custom-agents-for-cli
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: true,
        filePattern: "*.agent.md",
      },
    },
  ],
  [
    "copilotcli-plugin",
    {
      // `<plugin>/com.github.copilot/agents/*.agent.md`, the Agent Plugins 1.0
      // location for Copilot CLI custom agents.
      // https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-plugin-reference
      class: CopilotcliPluginSubagent,
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: false,
        filePattern: "*.agent.md",
      },
    },
  ],
  [
    "cortexcode",
    {
      // Snowflake Cortex Code subagents are native Markdown + YAML frontmatter
      // under `.cortex/agents/` (project) and `~/.snowflake/cortex/agents/` (user).
      // https://docs.snowflake.com/en/user-guide/cortex-code/extensibility
      class: CortexcodeSubagent,
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: true,
        filePattern: "*.md",
      },
    },
  ],
  [
    "cursor",
    {
      class: CursorSubagent,
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: true,
        filePattern: "*.md",
      },
    },
  ],
  [
    "deepagents",
    {
      class: DeepagentsSubagent,
      // deepagents (dcode) discovers each subagent as a directory containing an
      // AGENTS.md file (`.deepagents/agents/<name>/AGENTS.md`). Flat `.md` files
      // in the agents root are ignored by the loader, so the glob must descend
      // one level and match the per-agent AGENTS.md file.
      // https://github.com/langchain-ai/deepagents/blob/main/libs/code/deepagents_code/subagents.py
      meta: {
        // The loader reads only `name`, `description` and `model`.
        // https://github.com/langchain-ai/deepagents/blob/main/libs/code/deepagents_code/subagents.py
        toolLimits: "unsupported",
        supportsProject: true,
        supportsSimulated: false,
        // dcode discovers user-level subagents in `~/.deepagents/<agent_name>/agents/`.
        supportsGlobal: true,
        filePattern: "*/AGENTS.md",
      },
    },
  ],
  [
    "devin",
    {
      // Devin Local custom subagent profiles are native AGENT.md files in a
      // directory-per-agent layout: `.devin/agents/<name>/AGENT.md` (project)
      // and `~/.config/devin/agents/<name>/AGENT.md` (global). Devin also reads
      // a flat `<name>.md`, so import scans both layouts; generation and orphan
      // deletion stay on the directory form.
      // https://docs.devin.ai/cli/subagents
      class: DevinSubagent,
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: true,
        filePattern: "*/AGENT.md",
        importFilePatterns: ["*.md", "*/AGENT.md"],
        // The flat scan can reach a README or notes file beside the agents.
        skipInvalidImportFiles: true,
      },
    },
  ],
  [
    "devin-plugin",
    {
      // `<plugin>/agents/<name>/AGENT.md`, the same profile format as
      // `.devin/agents/`; a flat `agents/<name>.md` is imported as well.
      // https://docs.devin.ai/cli/extensibility/plugins/overview
      class: DevinPluginSubagent,
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: false,
        filePattern: "*/AGENT.md",
        importFilePatterns: ["*.md", "*/AGENT.md"],
        // The flat scan can reach a README or notes file beside the agents.
        skipInvalidImportFiles: true,
      },
    },
  ],
  [
    "factorydroid",
    {
      // Factory Droid custom droids are native Markdown files under
      // .factory/droids/ (project) and ~/.factory/droids/ (global).
      // https://docs.factory.com/harness/subagents
      class: FactorydroidSubagent,
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: true,
        filePattern: "*.md",
      },
    },
  ],
  [
    "fx",
    {
      // One agent profile per subagent: `.fx/agents/<name>/profile.json` plus
      // `prompt.md` (project) and the same under `~/.fx/agents/` (user).
      // Import reads `profile.json` and its sibling `prompt.md`; the orphan
      // sweep covers both files.
      // https://fx.sh/docs/configure-fx/agent-profiles.md
      class: FxSubagent,
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: true,
        filePattern: ["*/profile.json", "*/prompt.md"],
        importFilePatterns: ["*/profile.json"],
      },
    },
  ],
  [
    "gitlabduo",
    {
      // GitLab Duo workspace subagents (Developer Flow, GA in GitLab 19.6):
      // Markdown + YAML frontmatter under the shared project `.agents/agents/`.
      // No user-level location is documented, so project scope only.
      // https://docs.gitlab.com/user/duo_agent_platform/customize/workspace_subagents/
      class: GitlabduoSubagent,
      meta: {
        // GitLab Duo gives a subagent without `tools` no tools.
        toolLimits: "opt-in",
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: false,
        filePattern: "*.md",
        maxSubagents: GITLABDUO_MAX_SUBAGENTS,
      },
    },
  ],
  [
    "goose",
    {
      class: GooseSubagent,
      // Custom agents are Markdown files under .goose/agents/ (project) and
      // ~/.config/goose/agents/ (global); the old sub-recipe YAML surface was
      // never read by Goose's agent discovery.
      meta: {
        // The frontmatter holds only `name`, `description` and `model`.
        // https://goose-docs.ai/docs/guides/context-engineering/custom-agents/
        toolLimits: "unsupported",
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: true,
        filePattern: "*.md",
      },
    },
  ],
  [
    "hermesagent",
    {
      class: HermesagentSubagent,
      meta: {
        // The generated spec holds only the prompt and its slash command.
        toolLimits: "unsupported",
        supportsProject: true,
        supportsGlobal: true,
        supportsSimulated: false,
        filePattern: "*.json",
      },
    },
  ],
  [
    "grokbuild",
    {
      class: GrokbuildSubagent,
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: true,
        filePattern: "*.md",
      },
    },
  ],
  [
    "junie",
    {
      class: JunieSubagent,
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: true,
        // Junie reads `.md` and `.agent.md` files in its agent directories and
        // their immediate subdirectories, except `skills/`. The name comes from
        // frontmatter or the file name, never the directory.
        // https://junie.jetbrains.com/docs/junie-cli-subagents.html
        filePattern: ["*.md", "*/*.md"],
        supportsNestedPaths: true,
        maxNestingDepth: 1,
        excludedSubdirectories: ["skills"],
        importOnlyRootFilePattern: "*.md",
      },
    },
  ],
  [
    "kiro",
    {
      class: KiroSubagent,
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: false,
        filePattern: "*.json",
      },
    },
  ],
  [
    // Kiro CLI loads agent configs from both `.kiro/agents/` (workspace) and
    // `~/.kiro/agents/` (global); local agents take precedence over global
    // ones with the same name. Nested directories are read too, and the agent
    // name is the path without the extension (`team/planner.json` is
    // `team/planner`). https://kiro.dev/docs/custom-agents/
    "kiro-cli",
    {
      class: KiroCliSubagent,
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: true,
        filePattern: "**/*.json",
        supportsNestedPaths: true,
      },
    },
  ],
  [
    // Kiro IDE loads custom agents from `.kiro/agents/` (workspace) and
    // `~/.kiro/agents/` (global), including nested directories.
    // https://kiro.dev/docs/chat/subagents/ https://kiro.dev/docs/custom-agents/
    "kiro-ide",
    {
      class: KiroIdeSubagent,
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: true,
        filePattern: "**/*.md",
        supportsNestedPaths: true,
      },
    },
  ],
  [
    // Letta Code loads custom subagents from `.letta/agents/` (project) and
    // `~/.letta/agents/` (user). https://docs.letta.com/configuration/subagents/index.md
    "lettacode",
    {
      class: LettacodeSubagent,
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: true,
        filePattern: "*.md",
      },
    },
  ],
  [
    "kilo",
    {
      class: KiloSubagent,
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: true,
        filePattern: "*.md",
      },
    },
  ],
  [
    "kimchi",
    {
      // `<name>.md` directly in `.kimchi/agents/` (project) and
      // `~/.config/kimchi/harness/agents/` (user).
      // https://github.com/getkimchi/kimchi/blob/v1.70.1/docs/agents.md
      class: KimchiSubagent,
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: true,
        filePattern: "*.md",
      },
    },
  ],
  [
    "kimi-code",
    {
      class: KimiCodeSubagent,
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: true,
        filePattern: "**/*.md",
        supportsNestedPaths: true,
      },
    },
  ],
  [
    "kimi-code-plugin",
    {
      // `<plugin>/agents/*.md`, auto-discovered in the `.kimi-code/agents/` format.
      // https://github.com/MoonshotAI/kimi-code/blob/%40moonshot-ai/kimi-code%402.1.1/docs/en/customization/plugins.md
      class: KimiCodePluginSubagent,
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: false,
        filePattern: "*.md",
      },
    },
  ],
  [
    "mimocode",
    {
      class: MimocodeSubagent,
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: true,
        filePattern: "*.md",
      },
    },
  ],
  [
    "musecode",
    {
      // Muse Code custom agents: Markdown + YAML frontmatter under the shared
      // `.agents/agents/` (project) and `~/.config/muse/agents/` (global).
      // https://dev.meta.ai/docs/muse-code/agents
      class: MusecodeSubagent,
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: true,
        filePattern: "*.md",
      },
    },
  ],
  [
    "gajaecode",
    {
      // `.gjc/agents/*.md` (project) and `~/.gjc/agent/agents/*.md` (global).
      // https://github.com/Yeachan-Heo/gajae-code/blob/main/docs/customization.md
      class: GajaecodeSubagent,
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: true,
        filePattern: "*.md",
      },
    },
  ],
  [
    "omp",
    {
      class: OmpSubagent,
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: true,
        filePattern: "*.md",
      },
    },
  ],
  [
    "opencode",
    {
      class: OpenCodeSubagent,
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: true,
        filePattern: "*.md",
      },
    },
  ],
  [
    "opencodev1",
    {
      class: Opencodev1Subagent,
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: true,
        filePattern: "*.md",
      },
    },
  ],
  [
    "pool",
    {
      // Pool defines subagents inside its settings file
      // (`.poolside/settings.yaml` / `~/.config/poolside/settings.yaml`) under
      // `subagents.agents.<name>`. rulesync collapses every targeted subagent
      // into that block, keeping the file's other keys and Pool's built-in
      // `general` agent; the file is shared with the MCP feature and is never
      // deleted, so an empty aggregate is what retracts stale agents.
      // https://docs.poolside.ai/subagents
      class: PoolSubagent,
      meta: {
        // An agent entry has no tool field; the session's permissions apply.
        // https://docs.poolside.ai/subagents
        toolLimits: "unsupported",
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: true,
        emitsEmptyAggregate: true,
        filePattern: POOL_SETTINGS_FILE_NAME,
      },
    },
  ],
  [
    "qoder",
    {
      // Qoder subagents are native Markdown + YAML frontmatter under
      // `.qoder/agents/` (project) and `~/.qoder/agents/` (user/global).
      // https://docs.qoder.com/en/cli/04-extending-qoder-cli/subagent
      class: QoderSubagent,
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: true,
        filePattern: "*.md",
      },
    },
  ],
  [
    "qodercn",
    {
      // Qoder CN shares Qoder's `.qoder/agents/` project directory; user
      // subagents live under `~/.qoder-cn/agents/`.
      // https://docs.qoder.cn/user-guide/custom-agent
      class: QodercnSubagent,
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: true,
        filePattern: "*.md",
      },
    },
  ],
  [
    "qwencode",
    {
      // Qwen Code subagents are native Markdown + YAML frontmatter under
      // `.qwen/agents/` (project) and `~/.qwen/agents/` (user/global).
      class: QwencodeSubagent,
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: true,
        filePattern: "*.md",
      },
    },
  ],
  [
    "reasonix",
    {
      // DeepSeek-Reasonix native subagents are Skill profiles: directory-layout
      // `<name>/SKILL.md` files under `.reasonix/skills/` (project) and
      // `~/.reasonix/skills/` (global), whose frontmatter declares
      // `invocation: manual` and `runAs: subagent`.
      // https://github.com/esengine/DeepSeek-Reasonix/blob/main-v2/docs/SUBAGENT_PROFILES.md
      class: ReasonixSubagent,
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: true,
        filePattern: "*/SKILL.md",
      },
    },
  ],
  [
    "roo",
    {
      // Roo Code reads project custom modes from a single aggregated `.roomodes`
      // file at the workspace root (YAML). rulesync collapses every targeted
      // subagent into that file's `customModes` array.
      // https://roocodeinc.github.io/Roo-Code/features/custom-modes
      class: RooSubagent,
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: false,
        filePattern: ".roomodes",
      },
    },
  ],
  [
    "zoocode",
    {
      // Zoo Code keeps Roo's aggregated `.roomodes` file; the subclass adds
      // the post-fork per-mode `allowedMcpServers` allowlist (v3.60.0+) via
      // the `zoocode:` frontmatter section.
      // https://docs.zoocode.dev/features/custom-modes
      class: ZoocodeSubagent,
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: false,
        filePattern: ".roomodes",
      },
    },
  ],
  [
    "rovo",
    {
      // Rovo CLI, the successor to Rovo Dev CLI, reads user subagents from
      // `~/.rovo/subagents/`, not `~/.rovodev/subagents/`. Global-only, like
      // the rest of the `rovo` target.
      class: RovoSubagent,
      meta: {
        supportsProject: false,
        supportsSimulated: false,
        supportsGlobal: true,
        filePattern: "*.md",
      },
    },
  ],
  [
    "rovodev",
    {
      class: RovodevSubagent,
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: true,
        filePattern: "*.md",
      },
    },
  ],
  [
    "tabnine",
    {
      // Tabnine CLI subagents are native Markdown + YAML frontmatter under
      // `.tabnine/agent/agents/` (project) and `~/.tabnine/agent/agents/`
      // (user); Tabnine loads them once `experimental.enableAgents` is on.
      // https://docs.tabnine.com/main/getting-started/tabnine-cli/features/subagents
      class: TabnineSubagent,
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: true,
        filePattern: "*.md",
      },
    },
  ],
  [
    "takt",
    {
      class: TaktSubagent,
      meta: {
        // A persona file is the prompt alone, without frontmatter.
        toolLimits: "unsupported",
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: true,
        filePattern: "*.md",
      },
    },
  ],
  [
    "theia",
    {
      // Theia AI custom agents: `.agents/agents/<id>/agent.md`, one folder per
      // agent (the folder name is the id). Theia reads only the immediate
      // subfolders, so the flat `<name>.md` files the agentsmd and Antigravity
      // targets write into the same root are left alone by this pattern, and
      // theirs (`*.md`) never reach into these folders. Global agents live in a
      // product-specific prompt directory that is not documented.
      // https://theia-ide.org/docs/user_ai/#custom-agents
      class: TheiaSubagent,
      meta: {
        // A custom agent gets only the tools its prompt or the user's message
        // references (`~{tool}`).
        // https://github.com/eclipse-theia/theia/blob/master/packages/ai-chat/src/common/chat-agents.ts
        toolLimits: "opt-in",
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: false,
        filePattern: "*/agent.md",
        // Theia skips an `agent.md` without string `name`, `description` and
        // `defaultLLM`, so import does too (with a warning) instead of
        // aborting on one hand-written file.
        skipInvalidImportFiles: true,
      },
    },
  ],
  [
    "trae",
    {
      // Trae subagents are native Markdown + YAML frontmatter under
      // `.trae/agents/` (project only); Trae reads them once Settings > Beta >
      // "Enable Subagents Directory" is on. The documented user directory is
      // `~/.trae-cn/agents/` (CN build), so global scope is not written.
      // https://docs.trae.ai/ide/subagents?_lang=en
      class: TraeSubagent,
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: false,
        filePattern: "*.md",
      },
    },
  ],
  [
    "vibe",
    {
      class: VibeSubagent,
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: true,
        filePattern: "*.toml",
      },
    },
  ],
  [
    "vibe-plugin",
    {
      // `<plugin>/ai.mistral.vibe/agents/*.toml`, with the prompt inline.
      // https://github.com/mistralai/mistral-vibe/blob/v2.25.8/vibe/core/plugins/_native.py
      class: VibePluginSubagent,
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: false,
        filePattern: "*.toml",
      },
    },
  ],
  [
    "warpfactory",
    {
      // Warp Factories workers: `factory/workers/<name>/worker.md`, YAML
      // frontmatter plus the worker's prompt. A factory definition is a team
      // resource read from the committed repository, so there is no global
      // scope, and the tree is a committed output: not gitignored, and not
      // swept by `--delete`, since it routinely holds hand-written workers
      // (the factory's one foreman among them).
      // https://docs.warp.dev/factories/factory-as-code/
      class: WarpfactorySubagent,
      meta: {
        // The worker schema has no tool field and rejects unknown keys.
        // https://app.warp.dev/api/v1/factory-files/schemas/v1alpha1
        toolLimits: "unsupported",
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: false,
        // Overrides of imported workers sit one level deeper, at
        // `@<alias>/<name>/`.
        // https://docs.warp.dev/factories/shared-components/hosting-your-own/
        filePattern: ["*/worker.md", "@*/*/worker.md"],
        nestedPathException: {
          shape: "@<alias>/<name>.md",
          matches: (relativeFilePath) =>
            WarpfactorySubagent.isSupportedNestedPath(relativeFilePath),
        },
        // The v1alpha1 schema also accepts `workers/<name>/agent.md`, so
        // import reads both (`worker.md` wins in a directory holding both);
        // generation always writes `worker.md`.
        importFilePatterns: ["*/worker.md", "*/agent.md", "@*/*/worker.md", "@*/*/agent.md"],
        committedOutput: true,
      },
    },
  ],
  [
    "openbitfun",
    {
      // OpenBitFun custom agents are Markdown + YAML frontmatter under
      // `.openbitfun/agents/` (project) and `<user root>/agents/` (global).
      // https://github.com/openBitFun/OpenBitFun/blob/main/src/crates/execution/agent-runtime/src/custom_agent.rs
      class: OpenbitfunSubagent,
      meta: {
        // A subagent defaults to `readonly: true` and LS, Read, Glob and Grep.
        toolLimits: "opt-in",
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: true,
        filePattern: "*.md",
      },
    },
  ],
  [
    "openhands",
    {
      // OpenHands file-based agents are Markdown + YAML frontmatter under
      // `.openhands/agents/` (project) and `~/.openhands/agents/` (global);
      // the shared `.agents/agents/` is left to the agentsmd/Antigravity output.
      // https://docs.openhands.dev/sdk/guides/agent-file-based
      class: OpenhandsSubagent,
      meta: {
        // `tools` defaults to an empty list.
        // https://docs.openhands.dev/sdk/guides/agent-file-based
        toolLimits: "opt-in",
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: true,
        filePattern: "*.md",
      },
    },
  ],
  [
    "xum",
    {
      // Xum agent definitions are native Markdown + YAML frontmatter directly
      // under `.xum/agents/` (project) and `~/.xum/agents/` (user/global);
      // subfolders are ignored.
      // https://xum.cdr.dev/agents
      class: XumSubagent,
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: true,
        filePattern: "*.md",
      },
    },
  ],
  [
    "zcode",
    {
      // ZCode subagents are Markdown files with YAML frontmatter under
      // `.zcode/agents/` (project) and `~/.zcode/agents/` (global). The docs
      // describe only the user directory, but the runtime also loads the
      // project one (observed in the v3.14.3 agent runtime).
      // https://zcode.z.ai/en/docs/subagents
      class: ZcodeSubagent,
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: true,
        filePattern: "*.md",
      },
    },
  ],
  [
    "zero",
    {
      // Zero specialists are Markdown manifests under `.zero/specialists/`
      // (project) and `<user config dir>/zero/specialists/` (global).
      // https://github.com/Twigpine/zero/blob/main/docs/SPECIALISTS.md
      class: ZeroSubagent,
      meta: {
        // Without `tools` a specialist gets the `read-only` category.
        // https://github.com/Twigpine/zero/blob/main/internal/specialist/manifest.go
        toolLimits: "opt-in",
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: true,
        filePattern: "*.md",
      },
    },
  ],
  [
    "zcode-plugin",
    {
      // `<plugin>/agents/*.md`, parsed like `~/.zcode/agents/` ones.
      // https://zcode.z.ai/en/docs/plugin
      class: ZcodePluginSubagent,
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: false,
        filePattern: "*.md",
      },
    },
  ],
  [
    "deepcode",
    {
      // DeepCode agent presets are Markdown + YAML front matter under
      // `.agents/presets/` (project) and `~/.deepcode/agent-presets/` (global).
      // https://github.com/HKUDS/DeepCode/blob/main/docs/guide/configuration.md#agent-presets
      class: DeepcodeSubagent,
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: true,
        filePattern: "*.md",
      },
    },
  ],
]);

/**
 * Factory retrieval function type for dependency injection.
 * Allows injecting custom factory implementations for testing purposes.
 */
type GetFactory = (target: SubagentsProcessorToolTarget) => ToolSubagentFactory;

const defaultGetFactory: GetFactory = (target) => {
  const factory = toolSubagentFactories.get(target);
  if (!factory) {
    throw new Error(`Unsupported tool target: ${target}`);
  }
  return factory;
};

// Derive tool target arrays from factory metadata
const allToolTargetKeys = [...toolSubagentFactories.keys()];

const subagentsProcessorToolTargets: ToolTarget[] = allToolTargetKeys.filter((target) => {
  const factory = toolSubagentFactories.get(target);
  return factory?.meta.supportsProject ?? false;
});

const subagentsProcessorToolTargetsSimulated: ToolTarget[] = allToolTargetKeys.filter((target) => {
  const factory = toolSubagentFactories.get(target);
  return factory?.meta.supportsSimulated ?? false;
});

const subagentsProcessorToolTargetsGlobal: ToolTarget[] = allToolTargetKeys.filter((target) => {
  const factory = toolSubagentFactories.get(target);
  return factory?.meta.supportsGlobal ?? false;
});

/**
 * Stands in for a discovery root when a subagent came from a tool's own config
 * file rather than a directory (see `loadAdditionalImportFiles`). The angle
 * brackets keep it from ever matching a real relative directory path.
 */
const INLINE_SOURCE = "<inline>";

/**
 * The single "root" of the post-conversion output guard, which de-duplicates
 * `.rulesync/subagents/` paths rather than discovery roots.
 */
const OUTPUT_SOURCE = "<output>";

function compareRelativePathsShallowestFirst(left: string, right: string): number {
  const leftDepth = left.split(/[\\/]/u).length;
  const rightDepth = right.split(/[\\/]/u).length;
  if (leftDepth !== rightDepth) {
    return leftDepth - rightDepth;
  }
  return left < right ? -1 : left > right ? 1 : 0;
}

export class SubagentsProcessor extends FeatureProcessor {
  private readonly toolTarget: SubagentsProcessorToolTarget;
  private readonly global: boolean;

  protected override isGlobalScope(): boolean {
    return this.global;
  }

  protected override sweepsThroughInRootLinks(): boolean {
    return this.global;
  }
  private readonly getFactory: GetFactory;
  /**
   * Whether the last `loadRulesyncFiles` found a `subagents/` directory under
   * any input root. A project without one has not adopted the feature, so the
   * agents in its Pool settings are its own and must not be retracted.
   */
  private rulesyncSourceDirFound = false;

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
    const result = v.safeParse(SubagentsProcessorToolTargetSchema, toolTarget);
    if (!result.success) {
      throw new Error(
        `Invalid tool target for SubagentsProcessor: ${toolTarget}. ${formatError(result.error)}`,
      );
    }
    this.toolTarget = result.data;
    this.global = global;
    this.getFactory = getFactory;
  }

  override emitsToolFilesForEmptySource(): boolean {
    const { meta } = this.getFactory(this.toolTarget);
    if (meta.emitsEmptyAggregate !== true) {
      return false;
    }
    return this.rulesyncSourceDirFound;
  }

  async convertRulesyncFilesToToolFiles(rulesyncFiles: RulesyncFile[]): Promise<ToolFile[]> {
    const rulesyncSubagents = rulesyncFiles.filter(
      (file): file is RulesyncSubagent => file instanceof RulesyncSubagent,
    );

    const factory = this.getFactory(this.toolTarget);

    const targeted = rulesyncSubagents.filter((rulesyncSubagent) => {
      if (!factory.class.isTargetedByRulesyncSubagent(rulesyncSubagent)) {
        return false;
      }
      const skipWarning = SubagentsProcessor.getPathSkipWarning({
        toolTarget: this.toolTarget,
        meta: factory.meta,
        relativeFilePath: rulesyncSubagent.getRelativeFilePath(),
      });
      if (skipWarning !== undefined) {
        this.logger.warn(skipWarning);
        return false;
      }
      return true;
    });

    // Tools whose native format aggregates every subagent into a single shared
    // file (e.g. Roo's `.roomodes`) implement `fromRulesyncSubagents` to emit
    // one tool file holding all targeted subagents. Otherwise map one-to-one.
    if (factory.class.fromRulesyncSubagents) {
      // An empty aggregate retracts every agent a previous run generated, so
      // it is only emitted under the same gate as the generate flow: a source
      // directory must have been found. `convert`, whose sources come from
      // another tool, never finds one and so never wipes the target file.
      if (targeted.length === 0 && !this.emitsToolFilesForEmptySource()) {
        return [];
      }
      const toolSubagents = await factory.class.fromRulesyncSubagents({
        outputRoot: this.outputRoot,
        rulesyncSubagents: targeted,
        global: this.global,
        logger: this.logger,
      });

      const aggregated = Array.isArray(toolSubagents) ? toolSubagents : [toolSubagents];
      this.warnAboutMaxSubagents({
        count: targeted.length,
        maxSubagents: factory.meta.maxSubagents,
      });
      return aggregated;
    }

    const toolSubagents = targeted.map((rulesyncSubagent) =>
      factory.class.fromRulesyncSubagent({
        outputRoot: this.outputRoot,
        relativeDirPath: RulesyncSubagent.getSettablePaths().relativeDirPath,
        rulesyncSubagent: rulesyncSubagent,
        global: this.global,
        logger: this.logger,
      }),
    );
    if (factory.meta.supportsNestedPaths === true) {
      this.warnAboutDuplicateNames(toolSubagents);
    }
    this.warnAboutDuplicateGeneratedAgentIds(toolSubagents);
    await factory.class.warnAboutConflictingFiles?.({
      toolSubagents,
      logger: this.logger,
    });
    this.warnAboutMaxSubagents({
      count: toolSubagents.length,
      maxSubagents: factory.meta.maxSubagents,
    });
    return toolSubagents;
  }

  /**
   * Warn when more subagents target the tool than it accepts in one session.
   * The count is the number of targeted rulesync subagents, so a tool that
   * aggregates them into one file is checked the same way as a one-to-one one.
   */
  private warnAboutMaxSubagents({
    count,
    maxSubagents,
  }: {
    count: number;
    maxSubagents: number | undefined;
  }): void {
    if (maxSubagents !== undefined && count > maxSubagents) {
      this.logger.warn(
        `${count} subagents target ${this.toolTarget}, which refuses to start a session with more than ${maxSubagents}; narrow their \`targets\` to stay within the limit.`,
      );
    }
  }

  /**
   * On a nested layout the file name no longer tells agents apart: both
   * `reviewer.md` and `review/reviewer.md` can declare `name: reviewer`, and a
   * tool that identifies agents by name loads only one of them. Both files are
   * still written; the warning just makes the silent shadowing visible. The
   * name is the one the tool resolves (e.g. after a `kimi-code.name` override),
   * so clashes introduced by a tool-specific override are caught as well.
   */
  private warnAboutDuplicateNames(toolSubagents: readonly ToolSubagent[]): void {
    const pathsByName = new Map<string, string>();
    for (const toolSubagent of toolSubagents) {
      const name = toolSubagent.getImportIdentity();
      const path = toolSubagent.getRelativeFilePath();
      const claimedPath = pathsByName.get(name);
      if (claimedPath === undefined) {
        pathsByName.set(name, path);
        continue;
      }
      this.logger.warn(
        `Subagents "${claimedPath}" and "${path}" both declare name "${name}" for ${this.toolTarget}, which may load only one of them; rename one to keep both.`,
      );
    }
  }

  /**
   * Some tools let the frontmatter override the agent ID the file path would
   * give (OpenCode V2's `name`), so two files can resolve to one ID, e.g.
   * `code-review.md` with `name: reviewer` next to `reviewer.md`. Both files
   * are still written; the warning makes the clash visible.
   */
  private warnAboutDuplicateGeneratedAgentIds(toolSubagents: readonly ToolSubagent[]): void {
    const pathsById = new Map<string, string>();
    for (const toolSubagent of toolSubagents) {
      const id = toolSubagent.getGeneratedAgentId?.();
      if (id === undefined) {
        continue;
      }
      const path = toolSubagent.getRelativeFilePath();
      const claimedPath = pathsById.get(id);
      if (claimedPath === undefined) {
        pathsById.set(id, path);
        continue;
      }
      this.logger.warn(
        `Subagents "${claimedPath}" and "${path}" both resolve to agent ID "${id}" for ${this.toolTarget}, which loads only one of them; rename one or change its \`name\` to keep both.`,
      );
    }
  }

  async convertToolFilesToRulesyncFiles(toolFiles: ToolFile[]): Promise<RulesyncFile[]> {
    const toolSubagents = toolFiles.filter(
      (file): file is ToolSubagent => file instanceof ToolSubagent,
    );

    const rulesyncSubagents: RulesyncSubagent[] = [];

    for (const toolSubagent of toolSubagents) {
      // Skip simulated subagents as they can't be converted back to rulesync
      if (toolSubagent instanceof SimulatedSubagent) {
        this.logger.debug(
          `Skipping simulated subagent conversion: ${toolSubagent.getRelativeFilePath()}`,
        );
        continue;
      }

      // Tools whose native format aggregates many subagents into one file
      // (e.g. Roo's `.roomodes`) fan out to N rulesync subagents on import.
      if (toolSubagent.toRulesyncSubagents) {
        rulesyncSubagents.push(...toolSubagent.toRulesyncSubagents());
        continue;
      }

      rulesyncSubagents.push(toolSubagent.toRulesyncSubagent());
    }

    const uniqueRulesyncSubagents: RulesyncSubagent[] = [];
    // The last guard before `.rulesync/subagents/`, and the one the fan-out
    // above only reaches: two spellings of a name inside a single aggregate
    // file (`.roomodes`) never pass through the per-root de-duplication. Case
    // is folded here for the same reason it is folded there — the two paths
    // are one file on macOS and Windows. Roo lowercases its slugs, so a
    // fan-out collides exactly rather than only in case today; the
    // case-folded half of the guard is what keeps that an implementation
    // detail of the adapter rather than a correctness requirement.
    const claimedOutputPaths = new ClaimedIdentities();
    for (const rulesyncSubagent of rulesyncSubagents) {
      const outputPath = join(
        rulesyncSubagent.getRelativeDirPath(),
        rulesyncSubagent.getRelativeFilePath(),
      );
      const claimed = claimedOutputPaths.claim({ identity: outputPath, source: OUTPUT_SOURCE });
      if (claimed !== null) {
        this.logger.warn(
          claimed.spelling === outputPath
            ? `Multiple ${this.toolTarget} subagents resolve to "${outputPath}"; keeping the first and ignoring this copy.`
            : `${this.toolTarget} subagent "${outputPath}" differs only in case from "${claimed.spelling}", which is the same file on a case-insensitive filesystem; keeping the first and ignoring this copy.`,
        );
        continue;
      }
      uniqueRulesyncSubagents.push(rulesyncSubagent);
    }

    return uniqueRulesyncSubagents;
  }

  /**
   * Load subagent files from a single source-tree's `subagents/` subtree.
   * `sourceTree` is the source tree itself (e.g. `/repo/.rulesync` or
   * `/repo/.rulesync.local`).
   */
  private async loadRulesyncFilesForRoot(sourceTree: string): Promise<RulesyncSubagent[]> {
    const treeParent = dirname(sourceTree);
    const treeName = basename(sourceTree);
    const treeSubagentsDirPath = join(treeName, SUBAGENTS_FEATURE_SUBDIR);
    const treeCuratedSubagentsDirPath = join(treeName, CURATED_SUBAGENTS_FEATURE_SUBDIR);
    const subagentsDir = join(sourceTree, SUBAGENTS_FEATURE_SUBDIR);
    const curatedSubagentsDir = join(sourceTree, CURATED_SUBAGENTS_FEATURE_SUBDIR);

    // Strict: a source directory symlinked at a tree that is missing must not
    // read as "this feature has no sources", which would let `--delete` sweep
    // away everything generated from it.
    const dirExists = await directoryExistsStrict(subagentsDir);
    if (!dirExists) {
      this.logger.debug(`Rulesync subagents directory not found: ${subagentsDir}`);
      return [];
    }
    this.rulesyncSourceDirFound = true;

    const localMdFiles = (
      await findFilesByGlobs("**/*.md", {
        cwd: subagentsDir,
        followSymbolicLinks: true,
      })
    )
      .map((file) => relative(subagentsDir, file))
      .toSorted(compareRelativePathsShallowestFirst);
    // `subagents/.curated/` holds the subagents `rulesync install` fetched from
    // declared sources; the glob above leaves dot-directories out. A local
    // subagent of the same name takes precedence, as for rules and skills.
    const curatedMdFiles = (await directoryExistsStrict(curatedSubagentsDir))
      ? filterCuratedShadowedByLocal({
          localRelativePaths: localMdFiles,
          curatedRelativePaths: (await findFilesByGlobs("**/*.md", { cwd: curatedSubagentsDir }))
            .map((file) => relative(curatedSubagentsDir, file))
            .toSorted(compareRelativePathsShallowestFirst),
          artifactKind: "subagent",
          entryNoun: "file",
          treeDirPath: treeSubagentsDirPath,
          logger: this.logger,
        })
      : [];
    const mdFiles = [
      ...localMdFiles.map((relativeFilePath) => ({
        relativeDirPath: treeSubagentsDirPath,
        dirPath: subagentsDir,
        relativeFilePath,
      })),
      ...curatedMdFiles.map((relativeFilePath) => ({
        relativeDirPath: treeCuratedSubagentsDirPath,
        dirPath: curatedSubagentsDir,
        relativeFilePath,
      })),
    ];

    if (mdFiles.length === 0) {
      this.logger.debug(`No markdown files found in rulesync subagents directory: ${subagentsDir}`);
      return [];
    }

    this.logger.debug(`Found ${mdFiles.length} subagent files in ${subagentsDir}`);

    const rulesyncSubagents: RulesyncSubagent[] = [];

    for (const { relativeDirPath, dirPath, relativeFilePath: mdFile } of mdFiles) {
      const filepath = join(dirPath, mdFile);

      try {
        const load = async (): Promise<RulesyncSubagent> =>
          RulesyncSubagent.fromFile({
            outputRoot: treeParent,
            relativeDirPath,
            relativeFilePath: mdFile,
            validate: true,
          });
        const rulesyncSubagent =
          relativeDirPath === treeCuratedSubagentsDirPath
            ? await this.loadFetchedSource({
                kind: "subagent",
                sourcePath: join(relativeDirPath, mdFile),
                load: async () => this.withCanonicalFrontmatterOnly(await load()),
                // A README fetched along is not a subagent that had output.
                isOtherFile: (error) => error instanceof MissingFrontmatterError,
              })
            : await load();
        if (rulesyncSubagent === undefined) continue;

        rulesyncSubagents.push(rulesyncSubagent);
        this.logger.debug(`Successfully loaded subagent: ${mdFile}`);
      } catch (error) {
        // A file that could not be read at all is a different matter from one
        // that would not parse: it says nothing about whether the subagent is
        // still wanted, so letting the sweep run on it would delete output this
        // run simply could not load.
        if (isFileSystemError(error)) {
          this.reportRulesyncSourceLoadError({
            message: `Failed to read subagent file ${filepath}`,
            error,
          });
          continue;
        }

        // Deliberately a warning, not a source-load failure. `subagents/` is a
        // directory users also keep ordinary Markdown in (a README, notes), and
        // failing the run on those would both break every later `generate` and
        // freeze this feature's orphan sweep, so a subagent deleted from the
        // source would never be removed from the tool tree.
        this.logger.warn(`Failed to load subagent file ${filepath}: ${formatError(error)}`);
        continue;
      }
    }

    return rulesyncSubagents;
  }

  /**
   * A subagent fetched from a declared source, keeping only the canonical,
   * tool-neutral frontmatter fields and dropping every tool section, since
   * those are copied into the generated files and can grant tools,
   * permissions, hooks or MCP servers. A local subagent of the same name keeps
   * its tool-specific settings.
   */
  private withCanonicalFrontmatterOnly(subagent: RulesyncSubagent): RulesyncSubagent {
    const { frontmatter, droppedKeys } = keepCuratedFrontmatterKeys({
      frontmatter: subagent.getFrontmatter(),
      allowedKeys: CURATED_SUBAGENT_FRONTMATTER_KEYS,
    });
    if (droppedKeys.length === 0) {
      return subagent;
    }
    this.logger.warn(
      `Dropped frontmatter from source-installed subagent ${quoteForLog(join(subagent.getRelativeDirPath(), subagent.getRelativeFilePath()))}: ${droppedKeys.map(stripControlCharacters).join(", ")}. A subagent installed from a source keeps only these frontmatter fields: ${CURATED_SUBAGENT_FRONTMATTER_KEYS.join(", ")}. It cannot grant tools, permissions, hooks or MCP servers; copy it into .rulesync/ locally to keep tool-specific settings.`,
    );
    return new RulesyncSubagent({
      outputRoot: subagent.getOutputRoot(),
      relativeDirPath: subagent.getRelativeDirPath(),
      relativeFilePath: subagent.getRelativeFilePath(),
      frontmatter,
      body: subagent.getBody(),
    });
  }

  /**
   * Implementation of abstract method from Processor
   * Load and parse rulesync subagent files from every configured input root's
   * `.rulesync/subagents/` directory, merging by relative file path so a
   * subagent with the same target path from a later root replaces the
   * earlier root's copy.
   */
  async loadRulesyncFiles(): Promise<RulesyncFile[]> {
    this.rulesyncSourceDirFound = false;
    const perRoot = await Promise.all(
      this.inputRoots.map((root) => this.loadRulesyncFilesForRoot(root)),
    );

    const rulesyncSubagents = mergeByCaseInsensitiveIdentity({
      perRoot,
      identity: (subagent) => subagent.getRelativeFilePath(),
      artifactName: "subagent",
      logger: this.logger,
    });

    if (rulesyncSubagents.length === 0) {
      this.logger.debug(`No valid subagents found`);
      return [];
    }

    this.logger.debug(`Successfully loaded ${rulesyncSubagents.length} rulesync subagents`);

    return rulesyncSubagents;
  }

  /**
   * Implementation of abstract method from Processor
   * Load tool-specific subagent configurations and parse them into ToolSubagent instances
   */
  async loadToolFiles({
    forDeletion = false,
  }: {
    forDeletion?: boolean;
  } = {}): Promise<ToolFile[]> {
    const factory = this.getFactory(this.toolTarget);
    if (skipsCommittedOutputSweep({ meta: factory.meta, global: this.global, forDeletion })) {
      return [];
    }
    const paths = factory.class.getSettablePaths({ global: this.global });

    // Orphan deletion must only ever target the canonical generation directory,
    // so that import-only discovery roots (e.g. Junie's `.agents/`) are never
    // removed. Importing, on the other hand, scans every discovery root.
    const roots = forDeletion
      ? [paths.relativeDirPath]
      : [paths.relativeDirPath, ...(paths.importDirPaths ?? [])];
    const filePatternsFor = (root: (typeof roots)[number]): string | string[] =>
      rootFilePatternsOf(factory.meta, {
        forDeletion,
        canonical: root === paths.relativeDirPath,
      });

    const toolSubagents: ToolFile[] = [];
    // Track both destination paths and tool-specific logical identities. Claude
    // Code identifies agents by frontmatter name, but two differently named
    // files whose paths differ only in case still collide on macOS and Windows.
    const claimedRelativeFilePaths = new Map<string, { spelling: string; source: string }>();
    const claimedImportIdentities = new ClaimedIdentities();
    for (const root of roots) {
      const rootOutputRoot = typeof root === "string" ? this.outputRoot : root.outputRoot;
      const dirPath = typeof root === "string" ? root : root.relativeDirPath;
      const baseDir = join(rootOutputRoot, dirPath);
      if (forDeletion && (await directoryExists(baseDir))) {
        // A root that is a symbolic link, even one inside the output root
        // (a dotfiles checkout linked from the home directory), is not swept
        // through the link: it can lead to files rulesync does not manage. The
        // writes already went through it, so the run warns and carries on
        // rather than failing after its output landed.
        try {
          await assertWritablePathInsideRoot({
            rootPath: rootOutputRoot,
            targetPath: baseDir,
          });
        } catch (error) {
          this.logger.warn(
            `Skipping the orphan sweep for ${quoteForLog(baseDir)}; nothing under it is ` +
              `deleted: ${stripControlCharacters(formatError(error))}`,
          );
          continue;
        }
      }
      const subagentFilePaths = (
        await findFilesByGlobs(filePatternsFor(root), {
          cwd: baseDir,
          followSymbolicLinks: !forDeletion,
          ...excludedSubdirectoryIgnoreOf(factory.meta),
        })
      ).toSorted((left, right) =>
        compareRelativePathsShallowestFirst(relative(baseDir, left), relative(baseDir, right)),
      );

      // Compute the per-subagent file path relative to the tool's base directory.
      // For flat layouts (e.g. `<name>.md`) this is identical to `basename(path)`,
      // while for directory-per-agent layouts (e.g. deepagents' `<name>/AGENTS.md`)
      // it preserves the subdirectory so the subagent name is not lost.
      const toRelativeFilePath = (path: string): string => relative(baseDir, path);

      // Tools sharing their directory with another feature (see the
      // `isFileOwned` factory hook) claim only the files that carry their
      // ownership marker; everything else is skipped for both import and
      // orphan deletion so foreign files are never mis-imported or removed.
      let ownedFilePaths = subagentFilePaths;
      if (factory.class.isFileOwned) {
        const ownership = await Promise.all(
          subagentFilePaths.map((path) =>
            // Called through factory.class so a future implementation may
            // safely reference `this` (its own statics), like the other hooks.
            factory.class.isFileOwned!({
              outputRoot: rootOutputRoot,
              relativeDirPath: dirPath,
              relativeFilePath: toRelativeFilePath(path),
              forDeletion,
              logger: this.logger,
            }),
          ),
        );
        ownedFilePaths = subagentFilePaths.filter((_, index) => ownership[index]);
      }

      // Claude's agents directory may also contain README files. Only files
      // that actually parse as agents are eligible for import or deletion.
      // Keep filesystem errors fatal: a failed read must never turn a real
      // agent into an apparent orphan or silently truncate an import.
      const parsedFiles = skipsInvalidFiles(factory.meta, forDeletion)
        ? (
            await Promise.all(
              ownedFilePaths.map(async (path) => {
                try {
                  const file = await factory.class.fromFile({
                    outputRoot: rootOutputRoot,
                    relativeDirPath: dirPath,
                    relativeFilePath: toRelativeFilePath(path),
                    global: this.global,
                    logger: this.logger,
                  });
                  return { path, file };
                } catch (error) {
                  if (isFileSystemError(error)) throw error;
                  this.logger.warn(`Skipping non-agent file ${path}: ${formatError(error)}`);
                  return null;
                }
              }),
            )
          ).filter((entry): entry is { path: string; file: ToolSubagent } => entry !== null)
        : null;
      const parseableFilePaths = parsedFiles?.map(({ path }) => path) ?? ownedFilePaths;

      if (forDeletion) {
        await Promise.all(
          parseableFilePaths.map((path) =>
            assertWritablePathInsideRoot({
              rootPath: baseDir,
              targetPath: path,
            }),
          ),
        );
        toolSubagents.push(
          ...parseableFilePaths
            .map((path) =>
              factory.class.forDeletion({
                outputRoot: rootOutputRoot,
                relativeDirPath: dirPath,
                relativeFilePath: toRelativeFilePath(path),
                global: this.global,
              }),
            )
            .filter((subagent) => subagent.isDeletable()),
        );
        continue;
      }

      const loaded = parsedFiles
        ? parsedFiles.map(({ file }) => file)
        : await loadEachToolFile({
            filePaths: parseableFilePaths,
            load: async (path) => {
              const subagent = await factory.class.fromFile({
                outputRoot: rootOutputRoot,
                relativeDirPath: dirPath,
                relativeFilePath: toRelativeFilePath(path),
                global: this.global,
                logger: this.logger,
              });
              // Some formats (Codex CLI's TOML) are parsed only on conversion,
              // where a bad file would take the others with it.
              if (!subagent.toRulesyncSubagents) subagent.toRulesyncSubagent();
              return subagent;
            },
            message: `Failed to load a subagent file for tool target: ${this.toolTarget}`,
            logger: this.logger,
          });

      toolSubagents.push(
        ...this.claimStandaloneSubagents({
          loaded,
          dirPath,
          claimedRelativeFilePaths,
          claimedImportIdentities,
        }),
      );
    }

    // Import-only: merge in subagents defined outside the standalone-file layout
    // (e.g. OpenCode's inline `agent` block in `opencode.json`). A standalone
    // Markdown file with the same relative path takes precedence.
    if (!forDeletion && factory.class.loadAdditionalImportFiles) {
      const additionalSubagents = await factory.class.loadAdditionalImportFiles({
        outputRoot: this.outputRoot,
        global: this.global,
        logger: this.logger,
      });
      toolSubagents.push(
        ...this.claimInlineSubagents({
          additionalSubagents,
          claimedRelativeFilePaths: claimedImportIdentities,
        }),
      );
    }

    this.logger.debug(
      `Successfully loaded ${toolSubagents.length} ${this.toolTarget} subagents from ${roots.length} root(s)`,
    );
    return toolSubagents;
  }

  /**
   * Keeps the subagents from one discovery root whose destination path and
   * import identity are still unclaimed, warning about each copy that loses. Split out of
   * `loadToolFiles` so the two de-duplication passes stay readable side by
   * side (and so that method stays within the linter's complexity budget).
   *
   * When more than one discovery root is scanned (e.g. Junie's `.junie/agents/`
   * plus `.agents/`), two roots can hold a subagent with the same relative
   * path. A single root can also contain different paths with the same logical
   * name, or paths that differ only by case. Downstream conversion would
   * silently overwrite those files, so warn instead of failing and keep the
   * earlier file according to root precedence and deterministic path order.
   */
  private claimStandaloneSubagents({
    loaded,
    dirPath,
    claimedRelativeFilePaths,
    claimedImportIdentities,
  }: {
    loaded: readonly ToolSubagent[];
    dirPath: string;
    claimedRelativeFilePaths: Map<string, { spelling: string; source: string }>;
    claimedImportIdentities: ClaimedIdentities;
  }): ToolFile[] {
    const deduped: ToolFile[] = [];

    for (const subagent of loaded) {
      const sourceRelativeFilePath = subagent.getRelativeFilePath();
      // Aggregating formats (Roo and Pool) may contain no agents; converting
      // their empty config to a single RulesyncSubagent would throw.
      const destinationRelativeFilePath = subagent.toRulesyncSubagents
        ? sourceRelativeFilePath
        : subagent.toRulesyncSubagent().getRelativeFilePath();
      const pathKey = caseFoldIdentity(destinationRelativeFilePath);
      const pathClaim = claimedRelativeFilePaths.get(pathKey);
      if (pathClaim !== undefined) {
        this.logger.warn(
          pathClaim.spelling === destinationRelativeFilePath
            ? `Duplicate ${this.toolTarget} subagent output path "${destinationRelativeFilePath}" from "${sourceRelativeFilePath}" in ${dirPath}; keeping the earlier one and ignoring this copy.`
            : `${this.toolTarget} subagent output path "${destinationRelativeFilePath}" from "${sourceRelativeFilePath}" differs only in case from "${pathClaim.spelling}", which is the same file on a case-insensitive filesystem; keeping the earlier one and ignoring this copy.`,
        );
        continue;
      }

      const key = subagent.getImportIdentity();
      const claimed = claimedImportIdentities.claim({ identity: key, source: dirPath });
      if (claimed === null) {
        claimedRelativeFilePaths.set(pathKey, {
          spelling: destinationRelativeFilePath,
          source: dirPath,
        });
        deduped.push(subagent);
        continue;
      }

      // The winner is only in a "higher-precedence directory" when it came
      // from an earlier root; two spellings inside one directory collide just
      // as well, and saying otherwise sends the user looking for a root that
      // is not involved.
      const keptFrom =
        claimed.source === dirPath
          ? `the earlier one in ${dirPath}`
          : `the one from the higher-precedence ${claimed.source}`;
      this.logger.warn(
        claimed.spelling === key
          ? `Duplicate ${this.toolTarget} subagent "${key}" found in ${dirPath}; ` +
              `keeping ${keptFrom} and ignoring this copy.`
          : `Duplicate ${this.toolTarget} subagent "${key}" found in ${dirPath} differs only ` +
              `in case from "${claimed.spelling}"; keeping ${keptFrom} and ignoring this copy.`,
      );
    }

    return deduped;
  }

  /**
   * The same claim-or-warn pass for subagents defined inline in a tool's own
   * config file (see `loadAdditionalImportFiles`), which are scanned after
   * every standalone file so a Markdown file of the same name wins.
   */
  private claimInlineSubagents({
    additionalSubagents,
    claimedRelativeFilePaths,
  }: {
    additionalSubagents: readonly ToolSubagent[];
    claimedRelativeFilePaths: ClaimedIdentities;
  }): ToolFile[] {
    const deduped: ToolFile[] = [];

    for (const subagent of additionalSubagents) {
      const key = subagent.getImportIdentity();
      const claimed = claimedRelativeFilePaths.claim({ identity: key, source: INLINE_SOURCE });
      if (claimed === null) {
        deduped.push(subagent);
        continue;
      }

      // Two inline entries can collide with each other, with no standalone
      // file anywhere — so the winner is only "the standalone file" when the
      // claim did not come from this same inline pass.
      const kept =
        claimed.source === INLINE_SOURCE
          ? "the earlier inline definition"
          : `the standalone file in ${claimed.source}`;
      this.logger.warn(
        claimed.spelling === key
          ? `Duplicate ${this.toolTarget} subagent "${key}" defined inline; ` +
              `keeping ${kept} and ignoring the inline copy.`
          : `Inline ${this.toolTarget} subagent "${key}" differs only in case from ` +
              `"${claimed.spelling}"; keeping ${kept} and ignoring the inline copy.`,
      );
    }

    return deduped;
  }

  /**
   * Implementation of abstract method from FeatureProcessor
   * Return the tool targets that this processor supports
   */
  static getToolTargets({
    global = false,
    includeSimulated = false,
    importOnly = false,
  }: {
    global?: boolean;
    includeSimulated?: boolean;
    /** Keep only targets whose subagent files can be imported back. */
    importOnly?: boolean;
  } = {}): ToolTarget[] {
    const targets = SubagentsProcessor.getGenerationToolTargets({ global, includeSimulated });
    return importOnly
      ? targets.filter(
          (target) => SubagentsProcessor.getFactory(target)?.meta.supportsImport !== false,
        )
      : targets;
  }

  private static getGenerationToolTargets({
    global,
    includeSimulated,
  }: {
    global: boolean;
    includeSimulated: boolean;
  }): ToolTarget[] {
    if (global) {
      return [...subagentsProcessorToolTargetsGlobal];
    }
    if (!includeSimulated) {
      return subagentsProcessorToolTargets.filter(
        (target) => !subagentsProcessorToolTargetsSimulated.includes(target),
      );
    }
    return [...subagentsProcessorToolTargets];
  }

  static getToolTargetsSimulated(): ToolTarget[] {
    return [...subagentsProcessorToolTargetsSimulated];
  }

  /**
   * Convention section describing how simulated subagents are invoked, embedded
   * into a tool's root rule (e.g. AGENTS.md) by the rules feature.
   *
   * The section's fixed prose is wrapped at 80 columns (markdownlint's MD013
   * default), and its paths use forward slashes on every platform.
   */
  static getSimulatedConventionSection(): string {
    return `## Simulated Subagents

Simulated subagents are specialized AI assistants that can be invoked to handle
specific types of tasks. In this case, it can simply look like a custom slash
command. Simulated subagents can be called by custom slash commands.

When users call a simulated subagent, it will look for the corresponding
markdown file, \`${toPosixPath(join(RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "{subagent}.md"))}\` (or, for a subagent installed
from a declared source, \`${toPosixPath(join(RULESYNC_CURATED_SUBAGENTS_RELATIVE_DIR_PATH, "{subagent}.md"))}\`), and
execute its contents as the block of operations.

For example, if the user instructs
\`Call planner subagent to plan the refactoring\`, you have to look for the
markdown file, \`${toPosixPath(join(RULESYNC_SUBAGENTS_RELATIVE_DIR_PATH, "planner.md"))}\`, and execute its contents as the
block of operations.`;
  }

  /**
   * Why `generate` does not write the rulesync subagent at `relativeFilePath`
   * (relative to the subagents directory) for a tool, as the warning it logs,
   * or `undefined` when the path is written. Nested paths are skipped for
   * tools that read only a flat directory, sources deeper than the tool's
   * `maxNestingDepth`, and sources under its `excludedSubdirectories`.
   *
   * Shared by generation and by `rulesync doctor`, so doctor checks exactly
   * the subagents `generate` writes.
   */
  static getPathSkipWarning({
    toolTarget,
    meta,
    relativeFilePath,
  }: {
    toolTarget: ToolTarget;
    meta: ToolSubagentFactory["meta"];
    relativeFilePath: string;
  }): string | undefined {
    const path = relativeFilePath;
    if (meta.supportsNestedPaths !== true && /[/\\]/u.test(path)) {
      if (meta.nestedPathException?.matches(path)) return undefined;
      const shape = meta.nestedPathException?.shape;
      return `Skipping nested subagent "${path}" for ${toolTarget}, which only supports flat subagent paths${shape === undefined ? "" : ` and "${shape}" overrides`}.`;
    }
    const { maxNestingDepth, excludedSubdirectories } = meta;
    if (maxNestingDepth !== undefined && subdirectoryDepthOf(path) > maxNestingDepth) {
      return `Skipping nested subagent "${path}" for ${toolTarget}, which only reads subagents up to ${maxNestingDepth} subdirectory level(s) deep.`;
    }
    const topLevelDir = topLevelDirOf(path);
    if (topLevelDir !== undefined && excludedSubdirectories?.includes(topLevelDir)) {
      return `Skipping subagent "${path}" for ${toolTarget}, which does not read subagents from a "${topLevelDir}/" directory.`;
    }
    return undefined;
  }

  /**
   * Get the factory for a specific tool target.
   * This is a static version of the internal getFactory for external use.
   * @param target - The tool target. Must be a valid SubagentsProcessorToolTarget.
   * @returns The factory for the target, or undefined if not found.
   */
  static getFactory(target: ToolTarget): ToolSubagentFactory | undefined {
    // Validate that target is supported
    const result = v.safeParse(SubagentsProcessorToolTargetSchema, target);
    if (!result.success) {
      return undefined;
    }
    return toolSubagentFactories.get(result.data);
  }
}
