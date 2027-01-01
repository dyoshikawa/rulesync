import { basename, dirname, join, resolve } from "node:path";

import { ANTIGRAVITY_SKILLS_DIR_PATH } from "../../constants/antigravity-paths.js";
import { CODEXCLI_OPENAI_YAML_RELATIVE_PATH } from "../../constants/codexcli-paths.js";
import { SKILL_FILE_NAME } from "../../constants/general.js";
import {
  CURATED_SKILLS_FEATURE_SUBDIR,
  SKILLS_FEATURE_SUBDIR,
} from "../../constants/rulesync-paths.js";
import { ZED_SKILLS_DIR_PATH } from "../../constants/zed-paths.js";
import { AiDir } from "../../types/ai-dir.js";
import { DirFeatureProcessor } from "../../types/dir-feature-processor.js";
import {
  ClaimedIdentities,
  formatCuratedCaseCollisionWarning,
  groupSpellingsByCaseFoldedIdentity,
  mergeByCaseInsensitiveIdentity,
  sweepRefusalReason,
} from "../../types/feature-processor.js";
import type { FlattenedCommandNaming } from "../../types/features.js";
import { formatFetchedSourceError } from "../../types/rulesync-source-consumer.js";
import { skillsProcessorToolTargetTuple } from "../../types/tool-target-tuples.js";
import { ToolTarget } from "../../types/tool-targets.js";
import { caseFoldIdentity } from "../../utils/case-fold-identity.js";
import { quoteForLog, stripControlCharacters } from "../../utils/control-characters.js";
import {
  CURATED_SKILL_DROPPED_METADATA_KEYS,
  CURATED_SKILL_ESSENTIAL_KEYS,
  CURATED_SKILL_FRONTMATTER_KEYS,
  findInvalidFrontmatterKeys,
  keepCuratedFrontmatterKeys,
} from "../../utils/curated-frontmatter.js";
import { formatError } from "../../utils/error.js";
import {
  assertWritablePathInsideRoot,
  directoryExists,
  directoryExistsStrict,
  displayPath,
  listDirectoryEntryNames,
  listFileNames,
  listSubdirectoryNames,
  isFileSystemError,
} from "../../utils/file.js";
import type { Logger } from "../../utils/logger.js";
import {
  DiscardingLogger,
  warnOnceWithFallback,
  withFallbackLoggerTarget,
} from "../../utils/logger.js";
import { isReadRefused } from "../../utils/read-confinement.js";
import { reportToolLoadError } from "../../utils/tool-load-failure.js";
import { encodeToonRecords } from "../../utils/toon.js";
import { isRecord } from "../../utils/type-guards.js";
import * as v from "../../utils/valibot.js";
import {
  antigravityCommandSkillNameExists,
  rulesyncSkillTakesPrecedence,
} from "../commands/antigravity-command-skill-name.js";
import {
  isCodexcliCommandSkillDir,
  isLeftoverCodexcliCommandSkillDir,
} from "../commands/codexcli-command-skill-ownership.js";
import {
  holdsOnlyCommandOutput,
  type MatchingCommand,
  type OnCommandMatch,
} from "../commands/command-skill-ownership.js";
import {
  isZedCommandSkillFile,
  zedCommandSkillNameExists,
} from "../commands/zed-command-skill-name.js";
import { skipsCommittedOutputSweep } from "../shared/committed-output.js";
import { AgentsmdSkill } from "./agentsmd-skill.js";
import { AgentsSkillsSkill } from "./agentsskills-skill.js";
import { AiassistantSkill } from "./aiassistant-skill.js";
import { AiderdeskSkill } from "./aiderdesk-skill.js";
import { AmpSkill } from "./amp-skill.js";
import { AndroidstudioSkill } from "./androidstudio-skill.js";
import { AntigravityCliSkill } from "./antigravity-cli-skill.js";
import { AntigravityIdeSkill } from "./antigravity-ide-skill.js";
import { AntigravityPluginSkill } from "./antigravity-plugin-skill.js";
import { AugmentcodePluginSkill } from "./augmentcode-plugin-skill.js";
import { AugmentcodeSkill } from "./augmentcode-skill.js";
import { BbSkill } from "./bb-skill.js";
import { BobSkill } from "./bob-skill.js";
import { ClaudecodePluginSkill } from "./claudecode-plugin-skill.js";
import { ClaudecodeSkill } from "./claudecode-skill.js";
import { ClineSkill } from "./cline-skill.js";
import { CodebuddySkill } from "./codebuddy-skill.js";
import { CodewhaleSkill } from "./codewhale-skill.js";
import { CodexcliPluginSkill } from "./codexcli-plugin-skill.js";
import { CodexCliSkill } from "./codexcli-skill.js";
import { CommandcodePluginSkill } from "./commandcode-plugin-skill.js";
import { CommandcodeSkill } from "./commandcode-skill.js";
import { ContinueSkill } from "./continue-skill.js";
import { CopilotSkill } from "./copilot-skill.js";
import { CopilotcliPluginSkill } from "./copilotcli-plugin-skill.js";
import { CopilotcliSkill } from "./copilotcli-skill.js";
import { CortexcodeSkill } from "./cortexcode-skill.js";
import { CrushSkill } from "./crush-skill.js";
import { CursorSkill } from "./cursor-skill.js";
import { DeepagentsSkill } from "./deepagents-skill.js";
import { DeepcodeSkill } from "./deepcode-skill.js";
import { DevinPluginSkill } from "./devin-plugin-skill.js";
import { DevinSkill } from "./devin-skill.js";
import { DshSkill } from "./dsh-skill.js";
import { FactorydroidSkill } from "./factorydroid-skill.js";
import { FreehandSkill } from "./freehand-skill.js";
import { FxSkill } from "./fx-skill.js";
import { GajaecodeSkill } from "./gajaecode-skill.js";
import { GitlabduoPluginSkill } from "./gitlabduo-plugin-skill.js";
import { GitlabduoSkill } from "./gitlabduo-skill.js";
import { GooseSkill } from "./goose-skill.js";
import { GrokbuildSkill } from "./grokbuild-skill.js";
import { HermesagentSkill } from "./hermesagent-skill.js";
import { JcodeSkill } from "./jcode-skill.js";
import { JunieSkill } from "./junie-skill.js";
import { KiloSkill } from "./kilo-skill.js";
import { KimchiSkill } from "./kimchi-skill.js";
import { KimiCodePluginSkill } from "./kimi-code-plugin-skill.js";
import { KimiCodeSkill } from "./kimi-code-skill.js";
import { KiroCliSkill } from "./kiro-cli-skill.js";
import { KiroIdeSkill } from "./kiro-ide-skill.js";
import { KiroSkill } from "./kiro-skill.js";
import { LettacodeSkill } from "./lettacode-skill.js";
import { MakiSkill } from "./maki-skill.js";
import { MimocodeSkill } from "./mimocode-skill.js";
import { MusecodeSkill } from "./musecode-skill.js";
import { OmpSkill } from "./omp-skill.js";
import { OpenbitfunSkill } from "./openbitfun-skill.js";
import { OpenclawSkill } from "./openclaw-skill.js";
import { OpenCodeSkill } from "./opencode-skill.js";
import { Opencodev1Skill } from "./opencodev1-skill.js";
import { PiSkill } from "./pi-skill.js";
import { PoolSkill } from "./pool-skill.js";
import { QoderSkill } from "./qoder-skill.js";
import { QodercnSkill } from "./qodercn-skill.js";
import { QwencodeSkill } from "./qwencode-skill.js";
import { ReasonixSkill } from "./reasonix-skill.js";
import { ReplitSkill } from "./replit-skill.js";
import { RooSkill } from "./roo-skill.js";
import { RovoSkill } from "./rovo-skill.js";
import { RovodevSkill } from "./rovodev-skill.js";
import { RulesyncSkill, RulesyncSkillFrontmatterSchema } from "./rulesync-skill.js";
import { SimulatedSkill } from "./simulated-skill.js";
import { getLocalSkillDirNames, isAddressableSkillName } from "./skills-utils.js";
import { TaktSkill } from "./takt-skill.js";
import { TheiaSkill } from "./theia-skill.js";
import {
  ToolSkill,
  ToolSkillForDeletionParams,
  ToolSkillFromDirParams,
  ToolSkillFromFlatFileParams,
  ToolSkillFromRulesyncSkillParams,
  ToolSkillSettablePaths,
  emptyLoadedDescriptionWarning,
  isLenientImportSkillRoot,
  toolSkillImportRoots,
  toolSkillSearchRoots,
} from "./tool-skill.js";
import { TraeSkill } from "./trae-skill.js";
import { VibePluginSkill } from "./vibe-plugin-skill.js";
import { VibeSkill } from "./vibe-skill.js";
import { WarpSkill } from "./warp-skill.js";
import { WarpfactorySkill } from "./warpfactory-skill.js";
import { XumSkill } from "./xum-skill.js";
import { ZcodePluginSkill } from "./zcode-plugin-skill.js";
import { ZcodeSkill } from "./zcode-skill.js";
import { ZedSkill } from "./zed-skill.js";
import { ZeroSkill } from "./zero-skill.js";
import { ZoocodeSkill } from "./zoocode-skill.js";

/** The feature a directory in a skills tree belongs to. */
type SkillDirOwner =
  /** `otherNamingCommands` would claim it under the other `flattenedCommandNaming`. */
  | { feature: "skills"; otherNamingCommands: readonly MatchingCommand[] }
  /** `commands` are those that claim it, if any does. */
  | { feature: "other"; commands: readonly MatchingCommand[] };

/** What an import takes a directory in a skills tree for. */
type ImportSkillDirOwnership =
  | { kind: "skill" }
  /**
   * The output of a `codexcli` command that is no longer among the sources, or
   * of `renamedCommand`, which `flattenedCommandNaming` now writes elsewhere.
   */
  | { kind: "leftover"; renamedCommand: MatchingCommand | undefined }
  /** `commands` are those that claim it, if any does. */
  | { kind: "other-feature"; commands: readonly MatchingCommand[] };

/**
 * Factory entry for each tool skill class.
 * Stores the class reference and metadata for a tool.
 */
type ToolSkillFactory = {
  class: {
    isTargetedByRulesyncSkill(rulesyncSkill: RulesyncSkill): boolean;
    fromRulesyncSkill(params: ToolSkillFromRulesyncSkillParams): ToolSkill;
    fromDir(params: ToolSkillFromDirParams): Promise<ToolSkill>;
    /**
     * Optional loader for tools that also discover flat `<name>.md` skills.
     * Directory-form skills are loaded first and take precedence.
     */
    fromFlatFile?(params: ToolSkillFromFlatFileParams): Promise<ToolSkill>;
    forDeletion(params: ToolSkillForDeletionParams): ToolSkill;
    getSettablePaths(options?: { global?: boolean }): ToolSkillSettablePaths;
    /**
     * Optional hook for a tool whose skill directories depend on its own
     * settings file (e.g. Amp writes global skills to `~/.config/amp/skills/`
     * when `amp.skills.disableGlobalAgentsSkills` is set). Resolved once per
     * processor and used in place of {@link getSettablePaths} for generation,
     * import, orphan deletion and `listToolSkillNames`; the resolved
     * `relativeDirPath` is handed to `fromRulesyncSkill`.
     */
    resolveSettablePaths?(params: {
      outputRoot: string;
      global: boolean;
      logger: Logger;
    }): Promise<ToolSkillSettablePaths>;
    /**
     * Optional import-only hook for roots that cannot be known statically
     * because they are configured in the tool's own config file (e.g.
     * OpenCode's `skills.paths`). Appended after the declared import roots, so
     * a skill of the same name found in a managed root still wins.
     */
    getConfiguredImportRoots?(params: {
      outputRoot: string;
      global: boolean;
      /**
       * For reporting a root that was discovered but cannot be read. A root
       * that simply is not there is not worth a word; one that a scan found and
       * then had to drop is, because the skills in it are silently not
       * imported.
       */
      logger?: Logger;
    }): Promise<Array<{ outputRoot: string; relativeDirPath: string }>>;
    /**
     * Optional content-aware ownership filter for tools whose skills directory
     * is shared with another feature's output (e.g. Reasonix subagent profiles
     * living in `.reasonix/skills/` next to regular skills). When present, the
     * processor calls it for every discovered skill directory — for both
     * import and orphan-deletion enumeration — and skips directories it
     * returns false for.
     */
    isDirOwned?(params: {
      outputRoot: string;
      relativeDirPath: string;
      dirName: string;
      /**
       * The rulesync input roots (in overlay order), for hooks that decide
       * ownership by cross-referencing `.rulesync/` sources (e.g. Devin
       * command slugs). Ownership is decided across every root so an
       * overlay-only command still shadows the same-named skill.
       */
      inputRoots: readonly string[];
      /**
       * The scope being processed, for hooks whose co-owner exists in only one
       * of them (Factory Droid's checks output is project-only, so the same
       * directory name is an ordinary skill in global mode).
       */
      global: boolean;
      /**
       * For a hook that has to decide on a directory it cannot read (Copilot
       * keeps an unreadable personal skill a skill, and says so).
       */
      logger?: Logger;
      /** The name a nested command's directory gets; see `CommandsProcessor`. */
      flattenedCommandNaming?: FlattenedCommandNaming;
      /** For a hook that finds a command to be the owner, so an import can name it. */
      onCommandMatch?: OnCommandMatch;
    }): Promise<boolean>;
    /**
     * Optional write-direction counterpart of `isDirOwned`: the reason this
     * tool must not emit a skill directory of this name, or `null` when it
     * may. A name another feature owns must not be written from a rulesync
     * skill, because `isDirOwned` then refuses to delete it again and the
     * directory outlives the source it came from — so the two hooks have to
     * agree, and they take the same parameters (bar `isDirOwned`'s optional
     * `logger`: a write block is reported by the processor itself) to make
     * keeping them in step straightforward. The reason is logged verbatim, so
     * it must not embed anything read off disk.
     */
    getDirWriteBlockReason?(params: {
      outputRoot: string;
      relativeDirPath: string;
      dirName: string;
      inputRoots: readonly string[];
      global: boolean;
    }): Promise<string | null>;
    /**
     * Opt-in name policy for the flat half of the `--delete` orphan sweep, for
     * a tool that writes one `<name>.md` per skill into a root it shares with
     * the user's own files (TAKT's `.takt/facets/knowledge/`). It answers
     * whether `fileName` is a name this tool could itself have written there;
     * a name it could never have produced is nobody's orphan, and is left
     * alone.
     *
     * Declaring it is what opts a tool into that half of the sweep at all — a
     * tool without it has no flat file considered. It only ever narrows: the
     * derived check that the candidate names back the very file enumerated
     * still decides whether an individual file may go, so declaring this on a
     * directory-based tool cannot make it start deleting files.
     */
    canSweepFlatFileName?(params: { fileName: string }): boolean;
    /**
     * Optional generate-time hook for a tool whose own settings can make it
     * ignore the directory rulesync writes to (e.g. Amp's
     * `amp.skills.disableGlobalAgentsSkills`), or that limits the generated
     * skills as a whole (Zed's catalog budget). Called once per run, only when
     * at least one skill is generated for the tool; every returned message is
     * logged as a warning.
     */
    getGenerationWarnings?(params: {
      outputRoot: string;
      global: boolean;
      logger: Logger;
      /** The skills generated for the tool in this run. */
      toolSkills: readonly ToolSkill[];
    }): Promise<string[]>;
  };
  meta: {
    /** Whether the tool supports project (workspace-level) skills */
    supportsProject: boolean;
    /** Whether the tool supports simulated skills (embedded in rules) */
    supportsSimulated: boolean;
    /** Whether the tool supports global (user-level) skills */
    supportsGlobal: boolean;
    /**
     * When true, a skill directory that fails to load on import — for any
     * reason (unparseable YAML, invalid frontmatter, unreadable files) — is
     * warned about and skipped instead of aborting the whole import run.
     * Covers both directory-form skills and `fromFlatFile` loaders.
     * Independent of this flag, the lenient import roots (the Agent Skills
     * interop roots such as `.agents/skills/`, and Amp's
     * `~/.config/amp/skills/` — see {@link isLenientImportSkillRoot}) are
     * always imported leniently.
     */
    lenientImport?: boolean;
    /**
     * The tool reads its skills from the committed repository (Warp Factories'
     * `factory/skills/`), so the project directory is a committed output: the
     * gitignore derivation skips it, and the `--delete` orphan sweep leaves its
     * skill directories alone at project scope, because it routinely holds
     * hand-written skills (Warp's default definitions ship editable built-in
     * skills there) that no `.rulesync/skills/` source accounts for. A skill
     * directory this run generates is still kept exact (stale files inside it
     * are removed); a stale generated skill has to be removed by hand.
     */
    committedOutput?: boolean;
  };
};

/**
 * Supported tool targets for SkillsProcessor.
 * Using a tuple to preserve order for consistent iteration.
 */

export type SkillsProcessorToolTarget = (typeof skillsProcessorToolTargetTuple)[number];

// Schema for runtime validation
export const SkillsProcessorToolTargetSchema = v.picklist(skillsProcessorToolTargetTuple);

/**
 * Factory Map mapping tool targets to their skill factories.
 * Using Map to preserve insertion order for consistent iteration.
 */
export const toolSkillFactories = new Map<SkillsProcessorToolTarget, ToolSkillFactory>([
  [
    "agentsmd",
    {
      class: AgentsmdSkill,
      meta: { supportsProject: true, supportsSimulated: true, supportsGlobal: false },
    },
  ],
  [
    "agentsskills",
    {
      // The Agent Skills standard defines `~/.agents/skills/` as the personal/global
      // location in addition to project `.agents/skills/`. https://agentskills.io/specification
      class: AgentsSkillsSkill,
      // The Agent Skills client-implementation guide prescribes lenient
      // per-skill validation: skip a skill whose YAML is unparseable or whose
      // description is missing, log the error, and keep loading the rest.
      // `.agents/skills/` is the cross-vendor directory, so foreign-authored
      // skills are the most likely to be non-conformant.
      // https://agentskills.io/client-implementation/adding-skills-support
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: true,
        lenientImport: true,
      },
    },
  ],
  [
    "aiassistant",
    {
      // JetBrains AI Assistant 2026.1 auto-discovers committable project skills
      // from `.agents/skills/<name>/SKILL.md` (the Agent Skills standard). IDE-level
      // skill storage is internal, so only the project scope is supported.
      // https://www.jetbrains.com/help/ai-assistant/agent-skills.html
      class: AiassistantSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: false },
    },
  ],
  [
    "aiderdesk",
    {
      // `.aider-desk/skills/<name>/SKILL.md` (project) and
      // `~/.aider-desk/skills/<name>/SKILL.md` (global).
      // https://github.com/magiksoft/aider-desk/blob/main/docs-site/docs/agent-mode/skills.md
      class: AiderdeskSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "androidstudio",
    {
      // Gemini in Android Studio (Quail 1+) loads Agent Skills from
      // `.android-studio/skills/` at the project root or in the home directory.
      // https://developer.android.com/studio/gemini/skills
      class: AndroidstudioSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "amp",
    {
      // Amp reads Agent Skills from `.agents/skills/` (project) and
      // `~/.config/agents/skills/` (global). https://ampcode.com/docs/customize/skills
      class: AmpSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "antigravity-cli",
    {
      class: AntigravityCliSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "antigravity-ide",
    {
      class: AntigravityIdeSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "antigravity-plugin",
    {
      class: AntigravityPluginSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: false },
    },
  ],
  [
    "augmentcode",
    {
      // AugmentCode (Auggie CLI) skills are native Agent Skills directories
      // (<name>/SKILL.md) under .augment/skills/ (project) and
      // ~/.augment/skills/ (global). https://docs.augmentcode.com/cli/skills
      class: AugmentcodeSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "augmentcode-plugin",
    {
      // `<plugin>/skills/<name>/SKILL.md`. https://docs.augmentcode.com/cli/plugins
      class: AugmentcodePluginSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: false },
    },
  ],
  [
    "bob",
    {
      // IBM Bob skills are Anthropic-style Agent Skills directories
      // (<name>/SKILL.md) under .bob/skills/ (project) and ~/.bob/skills/
      // (global). https://bob.ibm.com/docs/ide/features/skills
      class: BobSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "claudecode",
    {
      class: ClaudecodeSkill,
      // Claude Code does not let one broken SKILL.md stop the others from
      // loading ("If the YAML between the markers doesn't parse, the skill
      // still loads with no fields set"), so import skips such a skill with a
      // warning instead of aborting the run — and every feature after skills.
      // https://code.claude.com/docs/en/skills
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: true,
        lenientImport: true,
      },
    },
  ],
  [
    "claudecode-plugin",
    {
      class: ClaudecodePluginSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: false },
    },
  ],
  [
    "claudecode-legacy",
    {
      class: ClaudecodeSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "cline",
    {
      class: ClineSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "codebuddy",
    {
      class: CodebuddySkill,
      // CodeBuddy Code reads <name>/SKILL.md directories from
      // .codebuddy/skills/ (project) and ~/.codebuddy/skills/ (user).
      // https://www.codebuddy.ai/docs/cli/skills
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: true,
      },
    },
  ],
  [
    "codewhale",
    {
      // Codewhale reads <name>/SKILL.md directories from .codewhale/skills/
      // (project) and ~/.codewhale/skills/ (user).
      // https://github.com/Hmbown/Codewhale/blob/main/docs/SKILLS.md
      class: CodewhaleSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "codexcli",
    {
      class: CodexCliSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "codexcli-plugin",
    {
      // `<plugin>/skills/<name>/SKILL.md`, the root `skills/` directory Codex
      // discovers in an Agent Plugins 1.0 bundle.
      // https://developers.openai.com/plugins/build/plugins
      class: CodexcliPluginSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: false },
    },
  ],
  [
    "commandcode",
    {
      // Command Code skills are Anthropic-style Agent Skills directories
      // (<name>/SKILL.md) under .commandcode/skills/ (project) and
      // ~/.commandcode/skills/ (user).
      // https://commandcode.ai/docs/skills
      class: CommandcodeSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "commandcode-plugin",
    {
      // `<plugin>/skills/<name>/SKILL.md`, the fixed Agent Plugins 1.0 location.
      // https://commandcode.ai/docs/plugins
      class: CommandcodePluginSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: false },
    },
  ],
  [
    "continue",
    {
      // Continue skills are Anthropic-style Agent Skills directories
      // (<name>/SKILL.md) under .continue/skills/ (project) and
      // ~/.continue/skills/ (user).
      // https://github.com/continuedev/continue/blob/5522c6f44ca0ac3528b37244818fbfa39b5af470/extensions/cli/src/util/loadMarkdownSkills.ts
      class: ContinueSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "copilot",
    {
      // GitHub Copilot reads project skills from `.github/skills/` and personal
      // skills from `~/.copilot/skills/`, so it supports both project and global.
      class: CopilotSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "copilotcli",
    {
      // Copilot CLI reads project skills from `.github/skills/` and personal
      // skills from `~/.copilot/skills/`, so it supports both project and global.
      class: CopilotcliSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "copilotcli-plugin",
    {
      // `<plugin>/skills/<name>/SKILL.md`, the fixed Agent Plugins 1.0 location.
      // https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-plugin-reference
      class: CopilotcliPluginSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: false },
    },
  ],
  [
    "cortexcode",
    {
      // Snowflake Cortex Code skills are Anthropic-style Agent Skills
      // directories (<name>/SKILL.md) under .cortex/skills/ (project) and
      // ~/.snowflake/cortex/skills/ (user).
      // https://docs.snowflake.com/en/user-guide/cortex-code/extensibility
      class: CortexcodeSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "crush",
    {
      // Crush auto-discovers project skills from `.crush/skills/` and global
      // skills from `~/.config/crush/skills/` (or `$CRUSH_SKILLS_DIR`).
      class: CrushSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "cursor",
    {
      class: CursorSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "deepagents",
    {
      // dcode discovers user-level skills in `~/.deepagents/<agent_name>/skills/`.
      class: DeepagentsSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "factorydroid",
    {
      // Factory Droid skills are native SKILL.md files under .factory/skills/
      // (project) and ~/.factory/skills/ (global).
      // https://docs.factory.com/harness/skills
      class: FactorydroidSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "freehand",
    {
      // `~/.freehand/skills/<name>/SKILL.md` (user, or `$FREEHAND_HOME/skills/`).
      // In a trusted project Freehand also reads `.agents/skills/`, which the
      // agentsskills target writes, so this target is global-only.
      // https://github.com/microsoft/FreeHand/blob/v0.1.6/docs/usage.md#skills
      class: FreehandSkill,
      meta: { supportsProject: false, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "fx",
    {
      // `~/.fx/skills/<name>/SKILL.md` (user). In a project fx also reads
      // `.agents/skills/` and `.claude/skills/`, which other targets write,
      // so this target is global-only.
      // https://fx.sh/docs/capabilities/skills.md
      class: FxSkill,
      meta: { supportsProject: false, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "goose",
    {
      class: GooseSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "hermesagent",
    {
      // Hermes Agent reads project skills from `<git root>/.hermes/skills/`
      // (and the shared `.agents/skills/`) since v0.20.3, gated by the user's
      // own `hermes skills trust` decision, and user skills from the profile's
      // `skills/`. rulesync writes the Hermes-native root in both scopes so it
      // never contends with the `agentsskills` target for `.agents/skills/`.
      // https://github.com/NousResearch/hermes-agent/blob/v1.1.1/apps/docs/content/en/user-guide/features/skills.md#project-local-skills
      class: HermesagentSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "gitlabduo",
    {
      // GitLab Duo reads project skills from the cross-tool `.agents/skills/`
      // directory and a top-level `skills/` directory (`.agents/skills/` wins
      // on a name clash), and user skills from `~/.gitlab/duo/skills/` (CLI
      // only, behind `--enable-global-skills`). rulesync writes the former and
      // imports from both.
      // https://docs.gitlab.com/user/duo_agent_platform/customize/agent_skills/
      class: GitlabduoSkill,
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: true,
        // The import-only `skills/` is a common, unrelated directory name, so a
        // malformed SKILL.md there is skipped on import rather than aborting
        // the run.
        lenientImport: true,
      },
    },
  ],
  [
    "gitlabduo-plugin",
    {
      // `<plugin>/skills/<name>/SKILL.md` in a GitLab Duo CLI plugin.
      // https://docs.gitlab.com/user/gitlab_duo_cli/customize/#create-a-plugin
      class: GitlabduoPluginSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: false },
    },
  ],
  [
    "grokbuild",
    {
      // Grok Build discovers skills under .grok/skills/ (project) and
      // ~/.grok/skills/ (global), each a SKILL.md directory.
      // https://docs.x.ai/build/features/skills-plugins-marketplaces
      class: GrokbuildSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "junie",
    {
      class: JunieSkill,
      // Junie derives a missing `description` from the body and, when it cannot
      // ("the body is also empty or contains only headings"), fails to load
      // that one skill rather than the whole set. Importing follows suit: the
      // skill is skipped with a warning instead of aborting the run.
      // https://junie.jetbrains.com/docs/agent-skills.html
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: true,
        lenientImport: true,
      },
    },
  ],
  [
    "kilo",
    {
      class: KiloSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "lettacode",
    {
      // Letta Code discovers Agent Skills (<name>/SKILL.md) from the shared
      // `.agents/skills/` root (project) and `~/.letta/skills/` (user).
      // https://docs.letta.com/configuration/skills/index.md
      class: LettacodeSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "kimchi",
    {
      // The shared `.agents/skills/` (project), which Kimchi reads beside its
      // own `.kimchi/skills/`, and `~/.config/kimchi/harness/skills/` (user).
      // https://docs.kimchi.dev/docs/coding-skills.md
      class: KimchiSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "kimi-code",
    {
      class: KimiCodeSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "kimi-code-plugin",
    {
      // `<plugin>/skills/<name>/SKILL.md`, read when the manifest declares
      // `"skills": "./skills/"`.
      // https://github.com/MoonshotAI/kimi-code/blob/%40moonshot-ai/kimi-code%402.1.1/docs/en/customization/plugins.md
      class: KimiCodePluginSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: false },
    },
  ],
  [
    "kiro",
    {
      class: KiroSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: false },
    },
  ],
  [
    // Kiro reads skills from `.kiro/skills/` (project) and `~/.kiro/skills/`
    // (global). https://kiro.dev/docs/skills/
    "kiro-cli",
    {
      class: KiroCliSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "kiro-ide",
    {
      class: KiroIdeSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "maki",
    {
      // `.maki/skills/<name>/SKILL.md` (project) and
      // `~/.config/maki/skills/<name>/SKILL.md` (user).
      // https://maki.sh/docs/skills/
      class: MakiSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "mimocode",
    {
      class: MimocodeSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "musecode",
    {
      // Muse Code reads Agent Skills from `.agents/skills/` (project) and from
      // `$XDG_CONFIG_HOME/muse/skills` / `~/.agents/skills` (user). Only the
      // XDG-default `~/.config/muse/skills` is emitted at global scope.
      // https://dev.meta.ai/docs/muse-code/extending.md
      class: MusecodeSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "gajaecode",
    {
      // `.gjc/skills/<name>/SKILL.md` (project) and
      // `~/.gjc/agent/skills/<name>/SKILL.md` (global).
      // https://github.com/Yeachan-Heo/gajae-code/blob/main/docs/skills.md
      class: GajaecodeSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "omp",
    {
      class: OmpSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "opencode",
    {
      class: OpenCodeSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "opencodev1",
    {
      class: Opencodev1Skill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "pi",
    {
      class: PiSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "pool",
    {
      // Pool discovers Agent Skills (`<name>/SKILL.md`) from `.poolside/skills/`
      // (project) and `~/.config/poolside/skills/` (global). It also scans the
      // shared `.agents/skills/` roots, which belong to the agentsskills target.
      // https://docs.poolside.ai/skills
      class: PoolSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "qoder",
    {
      // Qoder skills are directories (`<name>/SKILL.md`) under `.qoder/skills/`
      // (project) / `~/.qoder/skills/` (user), shared by the IDE and the CLI.
      // https://docs.qoder.com/en/cli/04-extending-qoder-cli/Skills
      class: QoderSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "qodercn",
    {
      // Qoder CN shares Qoder's `.qoder/skills/` project directory; user skills
      // live under `~/.qoder-cn/skills/`.
      // https://docs.qoder.cn/user-guide/skills
      class: QodercnSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "qwencode",
    {
      // Qwen Code Agent Skills are directories (`<name>/SKILL.md`) under
      // `.qwen/skills/` (project) / `~/.qwen/skills/` (personal/global).
      class: QwencodeSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "reasonix",
    {
      // DeepSeek-Reasonix discovers directory-layout skills (<name>/SKILL.md)
      // under .reasonix/skills/ (project) and ~/.reasonix/skills/ (global).
      // https://github.com/esengine/DeepSeek-Reasonix/blob/main-v2/docs/GUIDE.md
      class: ReasonixSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "replit",
    {
      // Replit Agent Skills document a user-level (personal) scope and follow the
      // open Agent Skills standard, which defines `.agents/skills/` (project) and
      // `~/.agents/skills/` (personal/global).
      // https://docs.replit.com/features/agent/skills (user-level scope)
      // https://agentskills.io/specification (`~/.agents/skills/` personal path)
      class: ReplitSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "roo",
    {
      class: RooSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "zoocode",
    {
      // Zoo Code keeps Roo's skills layout and `roo:` frontmatter section.
      class: ZoocodeSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "rovo",
    {
      // Rovo CLI, the successor to Rovo Dev CLI, reads user skills from
      // `~/.rovo/skills/` (and `~/.agents/skills/`), not `~/.rovodev/skills/`.
      // Global-only, like the rest of the `rovo` target.
      class: RovoSkill,
      meta: { supportsProject: false, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "rovodev",
    {
      class: RovodevSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "takt",
    {
      class: TaktSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "theia",
    {
      // Theia AI reads workspace skills from `.prompts/skills/` and the shared
      // `.agents/skills/` root, and user skills from its product-specific
      // configuration folder and `~/.agents/skills/`. Rulesync writes the
      // shared roots, read by every Theia-based product: `.agents/skills/`
      // (project) and `~/.agents/skills/` (global).
      // https://theia-ide.org/docs/user_ai/#agent-skills
      class: TheiaSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "trae",
    {
      // Trae reads Agent Skills from `.trae/skills/` (project) and
      // `~/.trae/skills/` (user). https://docs.trae.ai/ide/skills?_lang=en
      class: TraeSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "vibe",
    {
      // Vibe follows the Agent Skills format and discovers skills from
      // `.vibe/skills/` and `.agents/skills/` at project scope, and from
      // `~/.vibe/skills/` and `~/.agents/skills/` at user scope.
      class: VibeSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "vibe-plugin",
    {
      // `<plugin>/skills/<name>/SKILL.md`, parsed like `.vibe/skills/`.
      // https://github.com/mistralai/mistral-vibe/blob/v2.25.8/vibe/core/plugins/_native.py
      class: VibePluginSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: false },
    },
  ],
  [
    "warp",
    {
      class: WarpSkill,
      // Warp treats SKILL.md frontmatter as optional (`name` falls back to the
      // skill directory name; `description` falls back to the first non-heading
      // paragraph, truncated like Warp to 512 code points at a sentence or word
      // boundary, or to an empty string in Warp when none exists). The `warp`
      // import skips a skill with no derivable description rather than write
      // an empty one, and `lenientImport` turns that skip, like any other
      // invalid Warp skill (e.g. malformed frontmatter), into a warning
      // instead of aborting the run.
      // https://docs.warp.dev/agents/capabilities/skills/
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: true,
        lenientImport: true,
      },
    },
  ],
  [
    "warpfactory",
    {
      // Warp Factories factory-wide skills: `factory/skills/<name>/SKILL.md`,
      // available to every worker of the factory. Project scope only (a
      // factory definition is a team resource), and a committed output: Warp
      // reads it from the repository, and the directory also holds the
      // definition's own built-in skills. Skill reference files
      // (`factory/skills/*.yaml`) sit beside the directories and are neither
      // read nor written.
      // https://docs.warp.dev/factories/factory-skills/
      class: WarpfactorySkill,
      meta: {
        supportsProject: true,
        supportsSimulated: false,
        supportsGlobal: false,
        // The definition's skills may have been written for Warp alone; one
        // that is not a valid Agent Skill is skipped with a warning on import.
        lenientImport: true,
        committedOutput: true,
      },
    },
  ],
  [
    "openbitfun",
    {
      // OpenBitFun skills are directories (`<name>/SKILL.md`) under
      // `.openbitfun/skills/` (project) / the OS-dependent user skills dir
      // (`~/.local/share/openbitfun/skills` on Linux).
      // https://github.com/openBitFun/OpenBitFun/blob/main/docs/interactive-capabilities/capabilities/feature.skills.md
      class: OpenbitfunSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "xum",
    {
      // Xum skills are directories (`<name>/SKILL.md`) under `.xum/skills/`
      // (project) / `~/.xum/skills/` (user).
      // https://xum.cdr.dev/agents/agent-skills
      class: XumSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "jcode",
    {
      // jcode skills are directories (`<name>/SKILL.md`) under
      // `.jcode/skills/` (project) / `~/.jcode/skills/` (user).
      // https://github.com/1jehuang/jcode/blob/master/crates/jcode-app-core/src/tool/skill.rs
      class: JcodeSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "devin",
    {
      class: DevinSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "devin-plugin",
    {
      // `<plugin>/skills/<name>/SKILL.md`.
      // https://docs.devin.ai/cli/extensibility/plugins/overview
      class: DevinPluginSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: false },
    },
  ],
  [
    "zcode",
    {
      class: ZcodeSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "zero",
    {
      // Zero reads skills (`<name>/SKILL.md`) from its user skills root
      // `~/.local/share/zero/skills/`; project skill directories are not
      // supported, so the target is global-only.
      // https://github.com/Twigpine/zero/blob/main/docs/EXTENDING.md#3-skills
      class: ZeroSkill,
      meta: { supportsProject: false, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "zcode-plugin",
    {
      // `<plugin>/skills/<name>/SKILL.md`. https://zcode.z.ai/en/docs/plugin
      class: ZcodePluginSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: false },
    },
  ],
  [
    "zed",
    {
      class: ZedSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "dsh",
    {
      class: DshSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "openclaw",
    {
      // OpenClaw loads the execution folder's `.agents/skills/` (project) and
      // the managed/local `~/.openclaw/skills/` root (global).
      // https://docs.openclaw.ai/tools/skills
      class: OpenclawSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "bb",
    {
      // bb skills are directories (`<name>/SKILL.md`) under `.bb/skills/`
      // (project) and `<dataDir>/skills/` (global, `~/.bb/skills/` by default).
      // https://github.com/get-bb/bb/blob/main/docs/configuration.md#skills
      class: BbSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: true },
    },
  ],
  [
    "deepcode",
    {
      // DeepCode skills are directories (`<name>/SKILL.md`) under the
      // cross-tool `.agents/skills/` (project) / `~/.agents/skills/` (user).
      // https://github.com/HKUDS/DeepCode/blob/main/docs/guide/skills-and-memory.md
      class: DeepcodeSkill,
      meta: { supportsProject: true, supportsSimulated: false, supportsGlobal: true },
    },
  ],
]);

/**
 * Factory retrieval function type for dependency injection.
 * Allows injecting custom factory implementations for testing purposes.
 */
type GetFactory = (target: SkillsProcessorToolTarget) => ToolSkillFactory;

const defaultGetFactory: GetFactory = (target) => {
  const factory = toolSkillFactories.get(target);
  if (!factory) {
    throw new Error(`Unsupported tool target: ${target}`);
  }
  return factory;
};

// Derive tool target arrays from factory metadata
const skillsProcessorToolTargetsProject: ToolTarget[] = [...toolSkillFactories]
  .filter(([, factory]) => factory.meta.supportsProject)
  .map(([target]) => target);

const skillsProcessorToolTargetsSimulated: ToolTarget[] = [...toolSkillFactories]
  .filter(([, factory]) => factory.meta.supportsSimulated)
  .map(([target]) => target);

const skillsProcessorToolTargetsGlobal: ToolTarget[] = [...toolSkillFactories]
  .filter(([, factory]) => factory.meta.supportsGlobal)
  .map(([target]) => target);

/**
 * Whether a skill companion path is the Codex `agents/openai.yaml` sidecar,
 * compared case-insensitively and with either separator, since a
 * case-insensitive filesystem or Windows resolves those spellings to it.
 */
function isCodexOpenaiYaml(relativeFilePath: string): boolean {
  const normalize = (path: string): string => path.replaceAll("\\", "/").toLowerCase();
  return normalize(relativeFilePath) === normalize(CODEXCLI_OPENAI_YAML_RELATIVE_PATH);
}

export class SkillsProcessor extends DirFeatureProcessor {
  private readonly toolTarget: SkillsProcessorToolTarget;
  private readonly global: boolean;
  private readonly getFactory: GetFactory;
  private settablePathsPromise: Promise<ToolSkillSettablePaths> | undefined;
  private skippedDirCount = 0;
  private readonly flattenedCommandNaming: FlattenedCommandNaming;
  private readonly loadRetiredCommandDirPaths: (() => Promise<ReadonlySet<string>>) | undefined;
  private readonly sweptCommandDirPaths = new Set<string>();
  /** A stand-in for each fetched skill that was left out, to tell where its output is. */
  private readonly leftOutSkills: RulesyncSkill[] = [];

  constructor({
    outputRoot = process.cwd(),
    inputRoots,
    toolTarget,
    global = false,
    getFactory = defaultGetFactory,
    dryRun = false,
    loadRetiredCommandDirPaths,
    flattenedCommandNaming = "basename",
    logger,
  }: {
    outputRoot?: string;
    inputRoots?: readonly [string, ...string[]] | readonly string[];
    toolTarget: ToolTarget;
    global?: boolean;
    getFactory?: GetFactory;
    dryRun?: boolean;
    /**
     * Set when the commands feature of the same tool is retired in this run:
     * lists the absolute paths of the skill directories its commands are
     * written as. The commands feature sweeps none of them, so the skills
     * sweep takes them although {@link isOwnedSkillDir} leaves them to it.
     * Asked at most once, and only when there is a directory to sweep.
     */
    loadRetiredCommandDirPaths?: () => Promise<ReadonlySet<string>>;
    /** The setting the commands feature runs with, to know its directories. */
    flattenedCommandNaming?: FlattenedCommandNaming;
    logger: Logger;
  }) {
    super({
      outputRoot,
      inputRoots,
      dryRun,
      // Zero (like Cursor) reads skill frontmatter line by line, so a value
      // folded onto several lines would be cut short.
      avoidBlockScalars: toolTarget === "cursor" || toolTarget === "zero",
      logger,
    });
    const result = v.safeParse(SkillsProcessorToolTargetSchema, toolTarget);
    if (!result.success) {
      throw new Error(
        `Invalid tool target for SkillsProcessor: ${toolTarget}. ${formatError(result.error)}`,
      );
    }
    this.toolTarget = result.data;
    this.global = global;
    this.getFactory = getFactory;
    this.loadRetiredCommandDirPaths = loadRetiredCommandDirPaths;
    this.flattenedCommandNaming = flattenedCommandNaming;
  }

  /**
   * Whether {@link loadToolDirsToDelete} listed `dirPath` as the directory of a
   * retired command (see `loadRetiredCommandDirPaths`).
   */
  isRetiredCommandDir(dirPath: string): boolean {
    return this.sweptCommandDirPaths.has(resolve(dirPath));
  }

  /**
   * The tool's skill directories for this run: the static
   * `getSettablePaths({ global })`, or what the tool's optional
   * `resolveSettablePaths` hook reads off its own settings, resolved once.
   */
  private getToolSettablePaths(): Promise<ToolSkillSettablePaths> {
    if (this.settablePathsPromise === undefined) {
      const factory = this.getFactory(this.toolTarget);
      this.settablePathsPromise = factory.class.resolveSettablePaths
        ? factory.class.resolveSettablePaths({
            outputRoot: this.outputRoot,
            global: this.global,
            logger: this.logger,
          })
        : Promise.resolve(factory.class.getSettablePaths({ global: this.global }));
    }
    return this.settablePathsPromise;
  }

  async convertRulesyncDirsToToolDirs(rulesyncDirs: AiDir[]): Promise<AiDir[]> {
    const rulesyncSkills = rulesyncDirs.filter(
      (dir): dir is RulesyncSkill => dir instanceof RulesyncSkill,
    );

    const factory = this.getFactory(this.toolTarget);

    const toolSkills = (
      await Promise.all(
        rulesyncSkills.map(async (rulesyncSkill) => {
          const rulesyncFrontmatter = rulesyncSkill.getFrontmatter();
          const isClaudecodeScheduledTask =
            rulesyncFrontmatter.claudecode?.["scheduled-task"] === true;
          if (
            isClaudecodeScheduledTask &&
            this.toolTarget !== "claudecode" &&
            this.toolTarget !== "claudecode-legacy"
          ) {
            return null;
          }
          if (!factory.class.isTargetedByRulesyncSkill(rulesyncSkill)) {
            return null;
          }
          const dirName = rulesyncSkill.getDirName();
          if (isClaudecodeScheduledTask && !this.global) {
            // Claude Code reads scheduled tasks only from the user config
            // directory (~/.claude/scheduled-tasks/ or CLAUDE_CONFIG_DIR); no
            // project-level location is documented, so a project-scope copy
            // would never fire. Same policy as the user-scope-only sandbox keys
            // in claudecode-permissions.ts: warn and skip instead of writing a
            // file that looks live and does nothing.
            // @see https://code.claude.com/docs/en/desktop-scheduled-tasks
            this.logger.warn(
              `Skipping skill ${quoteForLog(dirName)} for '${this.toolTarget}': ` +
                "'claudecode.scheduled-task' skills are only read from the user " +
                "config directory (~/.claude/scheduled-tasks/), so nothing is written " +
                "at project scope. Generate it with --global instead; a stale copy an " +
                "earlier generate left under .claude/scheduled-tasks/ is removed by a " +
                "generate with --delete.",
            );
            return null;
          }
          const dirWriteBlockReason = await factory.class.getDirWriteBlockReason?.({
            outputRoot: this.outputRoot,
            relativeDirPath: (await this.getToolSettablePaths()).relativeDirPath,
            dirName,
            inputRoots: this.inputRoots,
            global: this.global,
          });
          if (dirWriteBlockReason !== undefined && dirWriteBlockReason !== null) {
            // Another feature owns this output directory, so the skills feature
            // never deletes it either: writing it here would leave a directory
            // that outlives the rulesync skill it came from. The name is quoted
            // and stripped because whoever wrote the repository chose it.
            this.logger.warn(
              `Skipping skill ${quoteForLog(dirName)} for ` +
                `'${this.toolTarget}': ${dirWriteBlockReason}`,
            );
            return null;
          }
          return factory.class.fromRulesyncSkill({
            outputRoot: this.outputRoot,
            rulesyncSkill: rulesyncSkill,
            global: this.global,
            logger: this.logger,
            ...(factory.class.resolveSettablePaths && {
              relativeDirPath: (await this.getToolSettablePaths()).relativeDirPath,
            }),
          });
        }),
      )
    ).filter((skill): skill is ToolSkill => skill !== null);

    if (toolSkills.length > 0 && factory.class.getGenerationWarnings) {
      const warnings = await factory.class.getGenerationWarnings({
        outputRoot: this.outputRoot,
        global: this.global,
        logger: this.logger,
        toolSkills,
      });
      for (const warning of warnings) {
        this.logger.warn(warning);
      }
    }

    return toolSkills;
  }

  async convertToolDirsToRulesyncDirs(toolDirs: AiDir[]): Promise<AiDir[]> {
    const toolSkills = toolDirs.filter((dir): dir is ToolSkill => dir instanceof ToolSkill);

    const rulesyncSkills: RulesyncSkill[] = [];
    for (const toolSkill of toolSkills) {
      // Skip simulated skills as they cannot be converted back
      if (toolSkill instanceof SimulatedSkill) {
        this.logger.debug(`Skipping simulated skill conversion: ${toolSkill.getDirPath()}`);
        continue;
      }
      rulesyncSkills.push(toolSkill.toRulesyncSkill());
    }

    return rulesyncSkills;
  }

  /**
   * Load rulesync skill directories from a single source-tree's `skills/`
   * (and `skills/.curated/`) subtree. `sourceTree` is the source tree
   * itself (e.g. `/repo/.rulesync` or `/repo/.rulesync.local`). Intra-tree:
   * local skills take precedence over curated skills with the same name.
   */
  private async loadRulesyncDirsForRoot(sourceTree: string): Promise<RulesyncSkill[]> {
    const treeParent = dirname(sourceTree);
    const treeName = basename(sourceTree);
    const treeSkillsDirPath = join(treeName, SKILLS_FEATURE_SUBDIR);
    const treeCuratedSkillsDirPath = join(treeName, CURATED_SKILLS_FEATURE_SUBDIR);
    const localDirNames = this.keepAddressableNames({
      names: [...(await getLocalSkillDirNames(sourceTree))],
      dirPath: join(treeParent, treeSkillsDirPath),
      kind: "directory",
    });

    const localSkills = await Promise.all(
      localDirNames.map((dirName) =>
        RulesyncSkill.fromDir({
          outputRoot: treeParent,
          relativeDirPath: treeSkillsDirPath,
          dirName,
          global: this.global,
        }),
      ),
    );

    // Keyed by case-folded name because two skill directories whose names
    // differ only in case collapse onto one directory on macOS/Windows.
    const localSkillNamesByIdentity = groupSpellingsByCaseFoldedIdentity(localDirNames);

    const curatedDirPath = join(sourceTree, CURATED_SKILLS_FEATURE_SUBDIR);
    let curatedSkills: RulesyncSkill[] = [];

    // Strict for the same reason as the local skills directory above: a
    // curated tree that cannot be resolved must not read as "no curated
    // skills".
    if (await directoryExistsStrict(curatedDirPath)) {
      const curatedDirNames = this.keepAddressableNames({
        names: await listSubdirectoryNames(curatedDirPath),
        dirPath: curatedDirPath,
        kind: "directory",
      });

      const nonConflicting = curatedDirNames.filter((name) => {
        const spellings = localSkillNamesByIdentity.get(caseFoldIdentity(name));

        if (spellings === undefined) {
          return true;
        }

        // An exact match is the documented local-wins-over-curated flow and
        // stays at debug level; a case-only match is ambiguous enough to
        // surface, mirroring the warning the cross-root merge emits. The exact
        // spelling is preferred so an unrelated case variant sitting next to
        // it does not turn a plain override into a spurious collision warning.
        if (spellings.includes(name)) {
          this.logger.debug(`Skipping curated skill "${name}": local skill takes precedence.`);
        } else {
          this.logger.warn(
            formatCuratedCaseCollisionWarning({
              artifactKind: "skill",
              entryNoun: "skill",
              treeDirPath: treeSkillsDirPath,
              curatedSpelling: name,
              localSpellings: spellings,
            }),
          );
        }

        return false;
      });

      const loadedSkills = await Promise.all(
        nonConflicting.map(async (dirName) => {
          const location = { outputRoot: treeParent, relativeDirPath: treeCuratedSkillsDirPath };
          let skill: RulesyncSkill;
          try {
            skill = await RulesyncSkill.fromDir({
              ...location,
              dirName,
              global: this.global,
              validate: false,
            });
          } catch (error) {
            if (isFileSystemError(error)) throw error;
            this.leaveOutSkill({
              ...location,
              dirName,
              name: dirName,
              targets: undefined,
              reason: formatFetchedSourceError({
                error,
                filePaths: [
                  join(curatedDirPath, dirName, SKILL_FILE_NAME),
                  join(curatedDirPath, dirName),
                ],
              }),
            });
            return undefined;
          }
          return this.withCanonicalFrontmatterOnly(skill);
        }),
      );
      curatedSkills = loadedSkills.filter((skill) => skill !== undefined);
    }

    return [...localSkills, ...curatedSkills];
  }

  /**
   * Leave a fetched skill out of the run with a warning, and keep what was
   * generated from it before (see {@link listUnreadableSourceDirs}): for the tools
   * in `targets`, or for every tool when it is not known.
   */
  private leaveOutSkill({
    outputRoot,
    relativeDirPath,
    dirName,
    name,
    targets: knownTargets,
    reason,
  }: {
    outputRoot: string;
    relativeDirPath: string;
    dirName: string;
    name: string;
    targets: unknown;
    reason: string;
  }): void {
    const { targets } = v.parse(RulesyncSkillFrontmatterSchema, {
      name,
      description: "",
      ...(knownTargets !== undefined && { targets: knownTargets }),
    });
    // `relativeDirPath` is the tree's `skills/.curated`.
    this.recordLeftOut({
      sourceTree: dirname(dirname(join(outputRoot, relativeDirPath))),
      identity: dirName,
    });
    this.leftOutSkills.push(
      new RulesyncSkill({
        outputRoot,
        relativeDirPath,
        dirName,
        frontmatter: { name, description: dirName, targets },
        body: "",
      }),
    );
    const keptNames =
      name === dirName
        ? quoteForLog(dirName)
        : `${quoteForLog(dirName)} (${quoteForLog(name)} for a tool that uses the skill's name)`;
    const keptFor = targets.includes("*") ? "every tool" : targets.join(", ");
    warnOnceWithFallback(
      this.logger,
      `Skipped source-installed skill ${quoteForLog(join(relativeDirPath, dirName))}: ${reason}. Output already generated from it is kept for ${keptFor}, under the name ${keptNames}. Fix it in the source, or copy it into .rulesync/skills/ and fix it there.`,
    );
  }

  /**
   * A skill fetched from a declared source, keeping only the canonical,
   * tool-neutral frontmatter fields and dropping every tool section, since
   * those are copied into the generated files and can grant tools or hooks
   * (Claude Code `allowed-tools` and `hooks`, for example). The tool blocks
   * inside `metadata` (OpenClaw's `metadata.openclaw`, Hermes Agent's
   * `metadata.hermes`) and a Codex `agents/openai.yaml` companion file (its
   * invocation policy and MCP dependencies) go too. The body and the other
   * companion files are kept. A local skill of the same name keeps its
   * tool-specific settings.
   *
   * `skill` was loaded without validation, since nobody here can fix a remote
   * file: a kept field with an invalid value is dropped with a warning, or
   * leaves the skill out (`undefined`) when it is an essential one, rather than
   * stopping the run.
   */
  private withCanonicalFrontmatterOnly(skill: RulesyncSkill): RulesyncSkill | undefined {
    const { frontmatter, droppedKeys } = keepCuratedFrontmatterKeys({
      frontmatter: skill.getMainFile()?.frontmatter ?? {},
      allowedKeys: CURATED_SKILL_FRONTMATTER_KEYS,
    });
    const skillPath = quoteForLog(join(skill.getRelativeDirPath(), skill.getDirName()));
    const { invalidKeys, reason } = findInvalidFrontmatterKeys({
      frontmatter,
      schema: RulesyncSkillFrontmatterSchema,
    });
    if (invalidKeys.some((key) => CURATED_SKILL_ESSENTIAL_KEYS.includes(key))) {
      const dirName = skill.getDirName();
      const name =
        typeof frontmatter.name === "string" && !invalidKeys.includes("name")
          ? frontmatter.name
          : dirName;
      this.leaveOutSkill({
        outputRoot: skill.getOutputRoot(),
        relativeDirPath: skill.getRelativeDirPath(),
        dirName,
        name,
        targets: invalidKeys.includes("targets") ? undefined : frontmatter.targets,
        reason: `invalid frontmatter (${reason})`,
      });
      return undefined;
    }
    if (invalidKeys.length > 0) {
      warnOnceWithFallback(
        this.logger,
        `Ignored invalid frontmatter of source-installed skill ${skillPath}: ${reason}. The skill is generated without ${invalidKeys.join(", ")}.`,
      );
      for (const key of invalidKeys) delete frontmatter[key];
    }
    if (isRecord(frontmatter.metadata)) {
      const metadata = { ...frontmatter.metadata };
      for (const key of CURATED_SKILL_DROPPED_METADATA_KEYS) {
        if (Object.hasOwn(metadata, key)) {
          delete metadata[key];
          droppedKeys.push(`metadata.${key}`);
        }
      }
      frontmatter.metadata = metadata;
    }
    const otherFiles = skill.getOtherFiles();
    const keptFiles = otherFiles.filter(
      (file) => !isCodexOpenaiYaml(file.relativeFilePathToDirPath),
    );
    const droppedFiles = otherFiles.length - keptFiles.length;
    if (droppedKeys.length > 0) {
      this.logger.warn(
        `Dropped frontmatter from source-installed skill ${skillPath}: ${droppedKeys.map(stripControlCharacters).join(", ")}. A skill installed from a source keeps only these frontmatter fields: ${CURATED_SKILL_FRONTMATTER_KEYS.join(", ")} (without ${CURATED_SKILL_DROPPED_METADATA_KEYS.map((key) => `metadata.${key}`).join(" or ")}). It cannot grant tools or hooks; copy it into .rulesync/skills/ locally to keep tool-specific settings.`,
      );
    }
    if (droppedFiles > 0) {
      this.logger.warn(
        `Dropped ${CODEXCLI_OPENAI_YAML_RELATIVE_PATH} from source-installed skill ${skillPath}: a skill installed from a source cannot set a Codex CLI invocation policy or MCP dependencies; copy it into .rulesync/skills/ locally to keep them.`,
      );
    }
    return new RulesyncSkill({
      outputRoot: skill.getOutputRoot(),
      relativeDirPath: skill.getRelativeDirPath(),
      dirName: skill.getDirName(),
      frontmatter: v.parse(RulesyncSkillFrontmatterSchema, frontmatter),
      body: skill.getBody(),
      otherFiles: keptFiles,
      global: skill.getGlobal(),
    });
  }

  /**
   * Implementation of abstract method from DirFeatureProcessor.
   *
   * Load and parse rulesync skill directories from every configured input
   * root's `.rulesync/skills/` tree (each root also honours its own
   * `.curated/` subdirectory). When two roots supply a skill with the same
   * directory name, the later root's skill replaces the earlier root's copy
   * atomically (companion files included) — an overlay always ships a whole
   * skill directory, never a partial patch.
   */
  async loadRulesyncDirs(): Promise<AiDir[]> {
    const perRoot = await Promise.all(
      this.inputRoots.map((root) => this.loadRulesyncDirsForRoot(root)),
    );

    const identity = (skill: RulesyncSkill): string => skill.getDirName();
    const allSkills = mergeByCaseInsensitiveIdentity({
      perRoot: this.withoutOverriddenByLeftOut({ perRoot, identity }),
      identity,
      artifactName: "skill",
      logger: this.logger,
    });

    this.logger.debug(`Successfully loaded ${allSkills.length} rulesync skills`);

    return allSkills;
  }

  /**
   * Where the tool has the skills {@link withCanonicalFrontmatterOnly} left out:
   * they could not be read, which does not make them unwanted.
   */
  override async listUnreadableSourceDirs(): Promise<AiDir[]> {
    const { class: skillClass } = this.getFactory(this.toolTarget);
    const skills = this.leftOutSkills.filter((skill) =>
      skillClass.isTargetedByRulesyncSkill(skill),
    );
    if (skills.length === 0) return [];
    // Converted without a word, only to learn whether the tool names a skill
    // after its directory or after its `name`.
    const logger = new DiscardingLogger();
    const names = await withFallbackLoggerTarget({
      logger,
      operation: async () =>
        skills.flatMap((rulesyncSkill) => {
          const dirName = rulesyncSkill.getDirName();
          try {
            const { outputRoot, global } = this;
            const toolSkill = skillClass.fromRulesyncSkill({
              outputRoot,
              rulesyncSkill,
              global,
              logger,
            });
            return [dirName, toolSkill.getDirName()];
          } catch {
            return [dirName];
          }
        }),
    });
    return toolSkillSearchRoots(await this.getToolSettablePaths()).flatMap((relativeDirPath) =>
      [...new Set(names)].map((dirName) =>
        skillClass.forDeletion({
          outputRoot: this.outputRoot,
          relativeDirPath,
          dirName,
          global: this.global,
        }),
      ),
    );
  }

  /**
   * Implementation of abstract method from DirFeatureProcessor
   * Load tool-specific skill configurations and parse them into ToolSkill instances
   */
  async loadToolDirs({
    ownershipRoots = [this.inputRoots],
  }: { ownershipRoots?: readonly (readonly string[])[] } = {}): Promise<AiDir[]> {
    const factory = this.getFactory(this.toolTarget);
    const paths = await this.getToolSettablePaths();
    const configuredRoots = factory.class.getConfiguredImportRoots
      ? await factory.class.getConfiguredImportRoots({
          outputRoot: this.outputRoot,
          global: this.global,
          logger: this.logger,
        })
      : [];
    const configuredRootPaths = new Set(configuredRoots.map((root) => root.relativeDirPath));
    const roots = [...toolSkillImportRoots(paths), ...configuredRoots];

    // Roots are scanned in precedence order and the first spelling of a name
    // wins. Case is folded because the skills are written back into a single
    // `.rulesync/skills/` tree, where two spellings of one name are one
    // directory on macOS and Windows.
    const claimedSkillNames = new ClaimedIdentities();
    // An exact repeat is an ordinary overlay and stays quiet, as it always
    // has. A collision that differs only in case is reported, because the
    // ignored copy is not the one whose name the user would search for — and
    // because on a case-sensitive filesystem, where the two really are
    // separate skills, this is the only sign that one of them was dropped.
    const claimSkillName = ({
      skill,
      relativeDirPath,
      sourcePath,
    }: {
      skill: ToolSkill;
      relativeDirPath: string;
      sourcePath: string;
    }): boolean => {
      const skillName = skill.getImportIdentity();
      const claimed = claimedSkillNames.claim({ identity: skillName, source: relativeDirPath });
      if (claimed === null) {
        return true;
      }
      if (claimed.spelling !== skillName) {
        this.logger.warn(
          `Case-insensitive ${this.toolTarget} skill collision: "${claimed.spelling}" and ` +
            `"${skillName}" resolve to the same skill directory. Keeping "${claimed.spelling}" ` +
            `from ${claimed.source === relativeDirPath ? "earlier in the same root" : `the higher-precedence ${claimed.source}`} ` +
            `and ignoring ${sourcePath}, which is not imported.`,
        );
      }
      return false;
    };
    // The loaders only report an empty description (`onEmptyDescription`); the
    // warning waits until the skill is claimed, because its text says the skill
    // is imported. A skill the loader then refused (a schema or directory-name
    // mismatch, a tool's own skip) never gets here, a shadowed duplicate is
    // turned away just above, and a simulated skill is never converted back
    // (see `convertToolDirsToRulesyncDirs`). Once per run and file, since
    // several targets read one `.agents/skills` tree.
    const warnOnImportedEmptyDescription = ({
      skill,
      emptyDescriptionFilePath,
    }: {
      skill: ToolSkill;
      emptyDescriptionFilePath: string | undefined;
    }): void => {
      if (emptyDescriptionFilePath === undefined || skill instanceof SimulatedSkill) {
        return;
      }
      warnOnceWithFallback(this.logger, emptyLoadedDescriptionWarning(emptyDescriptionFilePath));
    };
    const toolSkills: ToolSkill[] = [];
    let commandOutputCount = 0;
    for (const root of roots) {
      const rootOutputRoot = typeof root === "string" ? this.outputRoot : root.outputRoot;
      const relativeDirPath = typeof root === "string" ? root : root.relativeDirPath;
      const isConfiguredRoot = configuredRootPaths.has(relativeDirPath);
      // A root the tool's own config points at is arbitrary user territory,
      // the lenient import roots hold foreign-authored skills, and tools
      // flagged `lenientImport` follow a lenient-validation rule for every root
      // (the Agent Skills guide's prescription, or the tool's own loader keeping
      // the other skills when one is broken, as Claude Code does) — in all three cases
      // one bad skill must not take the whole import (and every feature after
      // it) down, so it is skipped with a warning instead.
      const isLenientRoot =
        isConfiguredRoot ||
        factory.meta.lenientImport === true ||
        isLenientImportSkillRoot(relativeDirPath);
      const skillsDirPath = join(rootOutputRoot, relativeDirPath);
      if (!(await directoryExists(skillsDirPath))) {
        continue;
      }
      const ownedDirNames: string[] = [];
      const undecidedDirNames: string[] = [];
      const candidateDirNames = this.keepAddressableNames({
        names: await listSubdirectoryNames(skillsDirPath),
        dirPath: skillsDirPath,
        kind: "directory",
      });
      for (const dirName of candidateDirNames) {
        // A skill whose SKILL.md a read confinement refuses (`import` and
        // `convert` at project scope; see `read-confinement.ts`) is left out,
        // reported by the confinement, rather than failing to load.
        if (await isReadRefused(join(skillsDirPath, dirName, SKILL_FILE_NAME))) {
          continue;
        }
        let ownership: ImportSkillDirOwnership;
        try {
          ownership = await this.getImportSkillDirOwnership({
            factory,
            skill: { outputRoot: rootOutputRoot, relativeDirPath, dirName },
            ownershipRoots,
          });
        } catch (error) {
          // The commands cannot be listed (a broken link at `commands/`, say), so
          // the directory may be the output of one: importing it is no option,
          // but the other features of the run need not stop.
          reportToolLoadError({
            logger: this.logger,
            message: `Cannot tell which ${this.toolTarget} skills were generated from commands`,
            reason: stripControlCharacters(formatError(error)),
          });
          undecidedDirNames.push(dirName);
          // Nor may a copy from a lower-precedence root be imported in its place.
          claimedSkillNames.claim({ identity: dirName, source: relativeDirPath });
          continue;
        }
        if (ownership.kind === "skill") {
          ownedDirNames.push(dirName);
          continue;
        }
        this.skippedDirCount += 1;
        const dir = { skillsDirPath, relativeDirPath, dirName };
        if (await this.reportSkippedSkillDir({ ...dir, ownership })) {
          commandOutputCount += 1;
        }
      }

      const directorySkills = (
        await Promise.all(
          ownedDirNames.map(async (dirName) => {
            // The source path travels with the skill because a warning has to
            // name the file on disk, and `getImportIdentity()` is not always
            // the directory name (Kimi Code derives it from frontmatter).
            const sourcePath = join(relativeDirPath, dirName);
            const emptyDescriptionFilePaths: string[] = [];
            try {
              return {
                skill: await factory.class.fromDir({
                  outputRoot: rootOutputRoot,
                  relativeDirPath,
                  dirName,
                  global: this.global,
                  onEmptyDescription: (skillFilePath) => {
                    emptyDescriptionFilePaths.push(skillFilePath);
                  },
                }),
                sourcePath,
                emptyDescriptionFilePath: emptyDescriptionFilePaths.at(0),
              };
            } catch (error) {
              if (!isLenientRoot) {
                throw error;
              }
              this.logger.warn(
                `Skipping ${quoteForLog(sourcePath)}: ` +
                  // The error names the same path, so it is stripped too.
                  stripControlCharacters(formatError(error)),
              );
              return null;
            }
          }),
        )
      ).filter((loaded) => loaded !== null);
      for (const { skill, sourcePath, emptyDescriptionFilePath } of directorySkills) {
        if (claimSkillName({ skill, relativeDirPath, sourcePath })) {
          toolSkills.push(skill);
          warnOnImportedEmptyDescription({ skill, emptyDescriptionFilePath });
        }
      }

      if (!factory.class.fromFlatFile) {
        continue;
      }
      const fromFlatFile = factory.class.fromFlatFile.bind(factory.class);
      // A flat file the tool ignores beside a directory of its name does not
      // stand in for one that was left out undecided.
      const directoryStems = new Set([...ownedDirNames, ...undecidedDirNames]);
      const flatFileNames = this.keepAddressableNames({
        // The suffix is applied while reading rather than after, so a `.md`
        // name that stands for a file of another name is not collapsed onto
        // that file and dropped by the filter.
        names: (
          await listFileNames(skillsDirPath, { nameFilter: (name) => name.endsWith(".md") })
        ).filter((fileName) => !directoryStems.has(basename(fileName, ".md"))),
        dirPath: skillsDirPath,
        kind: "file",
      });
      const flatSkills = (
        await Promise.all(
          flatFileNames.map(async (fileName) => {
            const sourcePath = join(relativeDirPath, fileName);
            const emptyDescriptionFilePaths: string[] = [];
            try {
              return {
                skill: await fromFlatFile({
                  outputRoot: rootOutputRoot,
                  relativeDirPath,
                  relativeFilePath: fileName,
                  global: this.global,
                  onEmptyDescription: (skillFilePath) => {
                    emptyDescriptionFilePaths.push(skillFilePath);
                  },
                }),
                sourcePath,
                emptyDescriptionFilePath: emptyDescriptionFilePaths.at(0),
              };
            } catch (error) {
              // Same tolerance as the directory-form loads above.
              if (!isLenientRoot) {
                throw error;
              }
              this.logger.warn(
                `Skipping ${quoteForLog(sourcePath)}: ` +
                  // The error names the same path, so it is stripped too.
                  stripControlCharacters(formatError(error)),
              );
              return null;
            }
          }),
        )
      ).filter((loaded) => loaded !== null);
      for (const { skill, sourcePath, emptyDescriptionFilePath } of flatSkills) {
        if (claimSkillName({ skill, relativeDirPath, sourcePath })) {
          toolSkills.push(skill);
          warnOnImportedEmptyDescription({ skill, emptyDescriptionFilePath });
        }
      }
    }

    this.reportCommandOutputCount(commandOutputCount);
    this.logger.debug(
      `Successfully loaded ${toolSkills.length} skills from ${roots.length} root(s)`,
    );
    return toolSkills;
  }

  /**
   * How many directories {@link loadToolDirs} left out because a command, or
   * another feature, generated them. Lets an import that found nothing else say
   * so instead of claiming there are no directories.
   */
  getSkippedDirCount(): number {
    return this.skippedDirCount;
  }

  /**
   * The names of the skills in the tool's own skill directory
   * (the resolved `relativeDirPath`, see `getToolSettablePaths`, under the output root),
   * without loading them: directory names, plus flat-file stems for tools that
   * read flat-file skills. Unlike {@link loadToolDirs}, import-only discovery
   * roots and the extra roots a tool's own config points at are not read, and
   * names nothing can address and directories another feature owns are left
   * out silently. Used by `rulesync doctor` to tell whether a referenced skill
   * is present where the tool loads it from.
   */
  async listToolSkillNames(): Promise<string[]> {
    const factory = this.getFactory(this.toolTarget);
    const { relativeDirPath } = await this.getToolSettablePaths();
    const skillsDirPath = join(this.outputRoot, relativeDirPath);
    if (!(await directoryExists(skillsDirPath))) {
      return [];
    }
    const names: string[] = [];
    for (const dirName of await listSubdirectoryNames(skillsDirPath)) {
      if (!isAddressableSkillName(dirName)) continue;
      if (
        await this.isOwnedSkillDir({
          factory,
          outputRoot: this.outputRoot,
          relativeDirPath,
          dirName,
        })
      ) {
        names.push(dirName);
      }
    }
    if (factory.class.fromFlatFile) {
      const fileNames = await listFileNames(skillsDirPath, {
        nameFilter: (name) => name.endsWith(".md"),
      });
      for (const fileName of fileNames) {
        const stem = basename(fileName, ".md");
        if (isAddressableSkillName(stem)) names.push(stem);
      }
    }
    return names;
  }

  /**
   * Drop the names nothing here can address, reporting each one. A flat-file
   * skill is named by its file name minus the extension, and that name reaches
   * `AiDir` exactly as a directory name does. See {@link isAddressableName} for
   * why such an entry can exist at all.
   *
   * The path reported is the one on disk rather than the name alone: the same
   * relative root exists in both the project and the home directory, and a run
   * that reads both would otherwise report only whichever it reached first.
   */
  private keepAddressableNames(params: {
    names: string[];
    dirPath: string;
    kind: "directory" | "file";
  }): string[] {
    const { names, dirPath, kind } = params;
    return names.filter((name) => {
      if (isAddressableSkillName(kind === "file" ? basename(name, ".md") : name)) {
        return true;
      }
      const consequence =
        kind === "file"
          ? `skill name cannot contain a path separator, so this file is neither imported nor ` +
            `swept as an orphan. Rename it by hand.`
          : `skill directory name cannot contain a path separator, so this directory is neither ` +
            `generated from nor swept as an orphan. Rename or remove it by hand.`;
      // Once per run, not once per tool target: the message names an entry on
      // disk, and every enabled target enumerates that same directory. Quoted
      // and stripped like every other message naming a path that came off disk
      // — the name is chosen by whoever wrote the repository. The quoting
      // doubles the backslash the message is about, which is what reading a
      // quoted string means.
      warnOnceWithFallback(
        this.logger,
        `Skipping ${quoteForLog(join(dirPath, name))}: a ${consequence}`,
      );
      return false;
    });
  }

  private async getImportSkillDirOwnership({
    factory,
    skill,
    ownershipRoots,
  }: {
    factory: ToolSkillFactory;
    skill: { outputRoot: string; relativeDirPath: string; dirName: string };
    ownershipRoots: readonly (readonly string[])[];
  }): Promise<ImportSkillDirOwnership> {
    const [generateRoots] = ownershipRoots;
    let leftover = true;
    const otherNamingCommands: MatchingCommand[] = [];
    for (const inputRoots of ownershipRoots) {
      const owner = await this.findSkillDirOwner({ factory, ...skill, inputRoots });
      if (owner.feature === "other") {
        // The first roots are the sources `generate` reads; they said "skill"
        // when a later one, the import destination, is asked.
        const isSkill =
          generateRoots !== undefined &&
          inputRoots !== generateRoots &&
          (await this.isSkillOfGenerateSources({
            skill,
            commands: owner.commands,
            generateRoots,
          }));
        return isSkill ? { kind: "skill" } : { kind: "other-feature", commands: owner.commands };
      }
      otherNamingCommands.push(...owner.otherNamingCommands);
      leftover &&= await isLeftoverCodexcliCommandSkillDir({
        ...skill,
        inputRoots,
        global: this.global,
        flattenedCommandNaming: this.flattenedCommandNaming,
      });
    }
    // Left from before `flattenedCommandNaming` was changed: not a skill, unless
    // it holds something else or came from a rulesync skill.
    const { outputRoot, relativeDirPath, dirName } = skill;
    if (
      otherNamingCommands.length > 0 &&
      (await holdsOnlyCommandOutput({
        skillDirPath: join(outputRoot, relativeDirPath, dirName),
        commands: otherNamingCommands,
      })) &&
      !(await this.rulesyncSkillExists({ dirName, inputRoots: ownershipRoots.flat() }))
    ) {
      return { kind: "other-feature", commands: otherNamingCommands };
    }
    if (!leftover) {
      return { kind: "skill" };
    }
    const renamedCommand = await this.findRenamedCodexcliCommand({ skill, ownershipRoots });
    return { kind: "leftover", renamedCommand };
  }

  /**
   * Whether a directory that `commands` of the import destination claim is a
   * skill of `generateRoots`, the sources `generate` reads: it writes a skill of
   * this name there, and the directory does not hold what the commands
   * generate. Directories a command may have written, because it cannot be read
   * or a marker says so, are left to the commands. Never asked the other way
   * round: what `generate` writes from a command may just be out of date, and
   * importing it would replace the skill of the destination.
   */
  private async isSkillOfGenerateSources({
    skill,
    commands,
    generateRoots,
  }: {
    skill: { outputRoot: string; relativeDirPath: string; dirName: string };
    commands: readonly MatchingCommand[];
    generateRoots: readonly string[];
  }): Promise<boolean> {
    const { outputRoot, relativeDirPath, dirName } = skill;
    if (commands.length === 0 || commands.some(({ bodies }) => bodies === undefined)) {
      return false;
    }
    const skillDirPath = join(outputRoot, relativeDirPath, dirName);
    return (
      (await rulesyncSkillTakesPrecedence({
        inputRoots: generateRoots,
        dirName,
        skillsRelativeDirPath: relativeDirPath,
        global: this.global,
      })) &&
      !(await holdsOnlyCommandOutput({ skillDirPath, commands })) &&
      // Without any source, this asks only for the marker of a codexcli command.
      !(await isLeftoverCodexcliCommandSkillDir({
        ...skill,
        inputRoots: [],
        global: this.global,
        flattenedCommandNaming: this.flattenedCommandNaming,
      }))
    );
  }

  /** The `codexcli` command that generated a marked directory under its other flattened name. */
  private async findRenamedCodexcliCommand({
    skill,
    ownershipRoots,
  }: {
    skill: { outputRoot: string; relativeDirPath: string; dirName: string };
    ownershipRoots: readonly (readonly string[])[];
  }): Promise<MatchingCommand | undefined> {
    const commands: MatchingCommand[] = [];
    for (const inputRoots of ownershipRoots) {
      await isCodexcliCommandSkillDir({
        ...skill,
        inputRoots,
        global: this.global,
        flattenedCommandNaming: this.flattenedCommandNaming,
        onCommandMatch: (command) => commands.push(command),
      });
    }
    return commands.find(({ byOtherNaming }) => byOtherNaming);
  }

  /** Whether one of `inputRoots` holds a local or curated skill of this name, in any case. */
  private async rulesyncSkillExists({
    dirName,
    inputRoots,
  }: {
    dirName: string;
    inputRoots: readonly string[];
  }): Promise<boolean> {
    const identity = caseFoldIdentity(dirName);
    for (const root of inputRoots) {
      for (const subdir of [SKILLS_FEATURE_SUBDIR, CURATED_SKILLS_FEATURE_SUBDIR]) {
        const names = await listDirectoryEntryNames(join(root, subdir));
        if (names.some((name) => caseFoldIdentity(name) === identity)) return true;
      }
    }
    return false;
  }

  /**
   * Warn that an import leaves out a directory a command claims, unless it
   * holds just what the command generates: a skill written by hand would
   * otherwise go unnoticed until a `--delete` run removes it once the command
   * is gone. Returns `true` for a command's own output, which the caller only
   * counts. A directory another feature claims is left out quietly.
   */
  private async reportSkippedSkillDir({
    skillsDirPath,
    relativeDirPath,
    dirName,
    ownership,
  }: {
    skillsDirPath: string;
    relativeDirPath: string;
    dirName: string;
    ownership: Exclude<ImportSkillDirOwnership, { kind: "skill" }>;
  }): Promise<boolean> {
    if (ownership.kind === "leftover") {
      const { renamedCommand } = ownership;
      warnOnceWithFallback(
        this.logger,
        `Skipping ${quoteForLog(join(relativeDirPath, dirName))}: rulesync generated it from ` +
          (renamedCommand === undefined
            ? "a codexcli command whose source is missing here, and as an ordinary skill other " +
              "tools could invoke it on their own. Restore the command in .rulesync/commands/, "
            : `the codexcli command ${quoteForLog(displayPath({ filePath: renamedCommand.filePath }))}, ` +
              "which `flattenedCommandNaming` now writes under another name, and as an ordinary " +
              "skill other tools could invoke it on their own. `rulesync generate --delete` " +
              "removes it, ") +
          "or delete the first line of its agents/openai.yaml to import it as a skill.",
      );
      return false;
    }
    const { commands } = ownership;
    const skillDirPath = join(skillsDirPath, dirName);
    const unreadable = commands.find(({ bodies }) => bodies === undefined);
    const command = unreadable ?? commands.at(-1);
    if (command === undefined) {
      return false;
    }
    if (command.byOtherNaming) {
      // Only the body was compared, and nothing protects this name from a sweep.
      warnOnceWithFallback(
        this.logger,
        `Skipping ${quoteForLog(join(relativeDirPath, dirName))}: it has the body of the command ` +
          `${quoteForLog(displayPath({ filePath: command.filePath }))}, which ` +
          "`flattenedCommandNaming` now writes under another name, so `rulesync generate --delete` " +
          "removes it. If it is a skill of your own, rename the directory to import it.",
      );
      return false;
    }
    if (await holdsOnlyCommandOutput({ skillDirPath, commands })) {
      return true;
    }
    // Once per directory, as several targets read one `.agents/skills` tree.
    warnOnceWithFallback(
      this.logger,
      `Skipping ${quoteForLog(join(relativeDirPath, dirName))}: its name belongs to the command ` +
        `${quoteForLog(displayPath({ filePath: command.filePath }))}, ` +
        (unreadable === undefined
          ? "but it does not hold what that command generates. If it is a skill of your own, " +
            "rename the directory to import it; if it is only out of date, `rulesync generate` " +
            "updates it; otherwise make the change in the command."
          : "which could not be read, so rulesync cannot tell whether that command generated it. " +
            "Fix the command, or rename the directory if it is a skill of your own."),
    );
    return false;
  }

  private reportCommandOutputCount(count: number): void {
    if (count === 0) return;
    this.logger.info(
      `Skipped ${count} skill director${count === 1 ? "y" : "ies"} of ${this.toolTarget} that ` +
        "rulesync generated from commands.",
    );
  }

  /**
   * Whether a skill directory in a shared root belongs to this feature at all,
   * via the optional `isDirOwned` factory hook. A tool without the hook owns
   * everything it finds. Shared by import and by both halves of the orphan
   * sweep, so ownership is decided the same way in all three — a directory
   * another feature generated (a Reasonix subagent profile in
   * `.reasonix/skills/`, a Devin command on the skills surface) is neither
   * imported as a skill nor deleted as an orphan one.
   */
  private async isOwnedSkillDir(
    params: Parameters<SkillsProcessor["findSkillDirOwner"]>[0],
  ): Promise<boolean> {
    return (await this.findSkillDirOwner(params)).feature === "skills";
  }

  /** {@link isOwnedSkillDir}, with the commands that claim a directory of another feature. */
  private async findSkillDirOwner({
    factory,
    outputRoot,
    relativeDirPath,
    dirName,
    inputRoots = this.inputRoots,
  }: {
    factory: ToolSkillFactory;
    outputRoot: string;
    relativeDirPath: string;
    dirName: string;
    inputRoots?: readonly string[];
  }): Promise<SkillDirOwner> {
    let commands: MatchingCommand[] = [];
    const otherNamingCommands: MatchingCommand[] = [];
    const onCommandMatch = (command: MatchingCommand): void => {
      (command.byOtherNaming ? otherNamingCommands : commands).push(command);
    };
    const { flattenedCommandNaming } = this;
    // Antigravity commands are emitted into the project `.agents/skills/` tree
    // that several other tools share, so a directory one of them emits is not
    // a skill for any of those tools, even in a run without the commands
    // feature or the Antigravity targets.
    if (
      !this.global &&
      relativeDirPath === ANTIGRAVITY_SKILLS_DIR_PATH &&
      (await antigravityCommandSkillNameExists({
        inputRoots,
        dirName,
        toolTargets: ["antigravity-ide", "antigravity-cli"],
        skillsRelativeDirPath: relativeDirPath,
        global: false,
        flattenedCommandNaming,
        onCommandMatch,
      }))
    ) {
      return { feature: "other", commands };
    }
    // A command matched by a check that then said no is not the owner.
    commands = [];
    // Zed commands are emitted into the shared `.agents/skills/` tree in both
    // scopes (project and home directory), so the same applies there — but
    // only to a directory holding what a Zed command writes, so a same-named
    // skill of someone who does not use Zed stays a skill.
    if (relativeDirPath === ZED_SKILLS_DIR_PATH) {
      const zedCommands: MatchingCommand[] = [];
      const isZedCommand = await zedCommandSkillNameExists({
        inputRoots,
        dirName,
        skillsRelativeDirPath: relativeDirPath,
        global: this.global,
        flattenedCommandNaming,
        onCommandMatch: (command) => zedCommands.push(command),
      });
      const skillDirPath = join(outputRoot, relativeDirPath, dirName);
      if (zedCommands.length > 0 && (await isZedCommandSkillFile({ skillDirPath }))) {
        zedCommands.forEach(onCommandMatch);
        if (isZedCommand) {
          return { feature: "other", commands };
        }
      }
    }
    commands = [];
    // Codex CLI commands are emitted into the same tree in both scopes. Their
    // directories carry a marker, so a same-named skill stays a skill.
    if (
      await isCodexcliCommandSkillDir({
        outputRoot,
        relativeDirPath,
        dirName,
        inputRoots,
        global: this.global,
        flattenedCommandNaming,
        onCommandMatch,
      })
    ) {
      return { feature: "other", commands };
    }
    commands = [];
    if (factory.class.isDirOwned === undefined) {
      return { feature: "skills", otherNamingCommands };
    }
    const isOwned = await factory.class.isDirOwned({
      outputRoot,
      relativeDirPath,
      dirName,
      inputRoots,
      global: this.global,
      logger: this.logger,
      flattenedCommandNaming,
      onCommandMatch,
    });
    return isOwned ? { feature: "skills", otherNamingCommands } : { feature: "other", commands };
  }

  protected override sweepsThroughInRootLinks(): boolean {
    return this.global;
  }

  /**
   * The tool's skills roots that exist on disk, each paired with its absolute
   * path and vetted as writable inside this run's output root. Shared by the
   * two halves of the orphan sweep so both look in exactly the same places,
   * under exactly the same guard.
   *
   * A root that fails the guard — a symbolic link, even one that stays inside
   * the output root, such as a dotfiles checkout linked from the home
   * directory — is left out with a warning rather than failing the run. The
   * write path already wrote through such a link, and the sweep runs after
   * those writes land, so throwing here would report a failure for a run whose
   * output is in place. Sweeping through the link is not an option either: it
   * can lead to a directory rulesync does not manage, and its entries would be
   * deleted as orphans.
   */
  private async loadExistingSkillsRoots(
    paths: ToolSkillSettablePaths,
  ): Promise<Array<{ root: string; skillsDirPath: string }>> {
    const existingRoots: Array<{ root: string; skillsDirPath: string }> = [];
    for (const root of toolSkillSearchRoots(paths)) {
      const skillsDirPath = join(this.outputRoot, root);
      if (!(await directoryExists(skillsDirPath))) {
        continue;
      }
      try {
        await assertWritablePathInsideRoot({
          rootPath: this.outputRoot,
          targetPath: skillsDirPath,
        });
      } catch (error) {
        this.logger.warn(
          `Skipping the orphan sweep for ${quoteForLog(skillsDirPath)}; nothing under it is ` +
            `deleted: ${stripControlCharacters(formatError(error))}`,
        );
        continue;
      }
      // `assertWritablePathInsideRoot` checks the deepest existing path only; a
      // link further up (a committed `.cursor -> .claude`) would let this
      // target's sweep delete another directory's skills.
      const sweepRefusal = await sweepRefusalReason({
        rootPath: this.outputRoot,
        dirPath: skillsDirPath,
        allowInRootLinks: this.sweepsThroughInRootLinks(),
      });
      if (sweepRefusal !== null) {
        this.logger.warn(
          `Skipping the orphan sweep for ${quoteForLog(skillsDirPath)}; nothing under it is ` +
            `deleted: ${sweepRefusal}`,
        );
        continue;
      }
      existingRoots.push({ root, skillsDirPath });
    }
    return existingRoots;
  }

  /**
   * Also gives the stem of each `<name>.md` entry for a tool whose skills can
   * be flat files (one that sweeps them, such as Takt, or reads them, such as
   * Kimi Code): only there is such a file a skill. A stray `lark-doc.md` next
   * to a directory-per-skill tool's skill directories is not one, and must
   * not hide a typo in a preserved name.
   */
  override async listSweepRootEntryNames(): Promise<string[]> {
    const factory = this.getFactory(this.toolTarget);
    const readsFlatFiles =
      factory.class.fromFlatFile !== undefined || factory.class.canSweepFlatFileName !== undefined;
    const paths = await this.getToolSettablePaths();
    const names: string[] = [];
    for (const root of toolSkillSearchRoots(paths)) {
      const entryNames = await listDirectoryEntryNames(join(this.outputRoot, root));
      names.push(...entryNames);
      if (readsFlatFiles) {
        names.push(
          ...entryNames.filter((name) => name.endsWith(".md")).map((name) => name.slice(0, -3)),
        );
      }
    }
    return names;
  }

  async loadToolDirsToDelete(): Promise<AiDir[]> {
    const factory = this.getFactory(this.toolTarget);
    if (skipsCommittedOutputSweep({ meta: factory.meta, global: this.global, forDeletion: true })) {
      return [];
    }
    const paths = await this.getToolSettablePaths();
    const roots = toolSkillSearchRoots(paths);

    const toolSkills: AiDir[] = [];
    let retiredCommandDirPaths: ReadonlySet<string> | undefined;
    for (const { root, skillsDirPath } of await this.loadExistingSkillsRoots(paths)) {
      const dirNames = this.keepAddressableNames({
        names: await listSubdirectoryNames(skillsDirPath, { followSymbolicLinks: false }),
        dirPath: skillsDirPath,
        kind: "directory",
      });
      for (const dirName of dirNames) {
        await assertWritablePathInsideRoot({
          rootPath: skillsDirPath,
          targetPath: join(skillsDirPath, dirName),
        });
        retiredCommandDirPaths ??= (await this.loadRetiredCommandDirPaths?.()) ?? new Set();
        const dirPath = resolve(skillsDirPath, dirName);
        if (retiredCommandDirPaths.has(dirPath)) {
          this.sweptCommandDirPaths.add(dirPath);
        } else if (
          !(await this.isOwnedSkillDir({
            factory,
            outputRoot: this.outputRoot,
            relativeDirPath: root,
            dirName,
          }))
        ) {
          continue;
        }
        const toolSkill = factory.class.forDeletion({
          outputRoot: this.outputRoot,
          relativeDirPath: root,
          dirName,
          global: this.global,
        });
        toolSkills.push(toolSkill);
      }
    }

    this.logger.debug(
      `Successfully loaded ${toolSkills.length} skills for deletion under ${roots.join(", ")}`,
    );
    return toolSkills;
  }

  /**
   * The flat `<name>.md` skill files to consider for deletion, for a tool that
   * writes one file per skill into a shared facet root (TAKT's
   * `.takt/facets/knowledge/`) instead of a directory per skill. Those files
   * are invisible to {@link loadToolDirsToDelete}, which enumerates
   * subdirectories — of which such a tool creates none.
   *
   * A directory-based tool contributes nothing here: it declares no
   * `canSweepFlatFileName` policy, so its roots are never listed, and a
   * candidate built for one of its `.md` files would name a directory of its
   * own rather than that file anyway. A stray Markdown file next to its skill
   * directories is not a skill of its, and must not be swept as one.
   */
  override async loadToolFlatFilesToDelete(): Promise<AiDir[]> {
    const factory = this.getFactory(this.toolTarget);
    // Bound to the class, so a policy that grows a `this.` reference later
    // keeps working: it is called from inside a filter callback, where an
    // unbound static would be called with no receiver at all.
    const canSweepFlatFileName = factory.class.canSweepFlatFileName?.bind(factory.class);
    // Opt-in, and the opt-in is the whole gate: a tool that declares no name
    // policy for this root has no flat file of its considered, and its roots
    // are not even listed. That is what every directory-based tool wants —
    // a stray Markdown file next to its skill directories is not a skill of
    // its, and must not be swept as one.
    if (canSweepFlatFileName === undefined) {
      return [];
    }
    const paths = await this.getToolSettablePaths();
    const roots = toolSkillSearchRoots(paths);

    const toolSkills: AiDir[] = [];
    for (const { root, skillsDirPath } of await this.loadExistingSkillsRoots(paths)) {
      const fileNames = this.keepAddressableNames({
        // Symbolic links are left out, as they are for the directory half of
        // the sweep: a link that happens to share a generated file's name is
        // not that file, and removing it deletes something rulesync never
        // wrote there. Hidden files are left out for the same reason
        // `listFileNames` omits them everywhere else: a dotfile in the root is
        // the tool's or the editor's, never a skill this run wrote.
        names: await listFileNames(skillsDirPath, {
          nameFilter: (name) => name.endsWith(".md") && canSweepFlatFileName({ fileName: name }),
          followSymbolicLinks: false,
        }),
        dirPath: skillsDirPath,
        kind: "file",
      });
      for (const fileName of fileNames) {
        const filePath = join(skillsDirPath, fileName);
        await assertWritablePathInsideRoot({
          rootPath: skillsDirPath,
          targetPath: filePath,
        });
        // The stem is the skill's name for a tool that writes `<name>.md`,
        // which is why the enumeration above is limited to `.md` in the first
        // place: it is what the candidate is built from.
        const dirName = basename(fileName, ".md");
        const toolSkill = factory.class.forDeletion({
          outputRoot: this.outputRoot,
          relativeDirPath: root,
          dirName,
          global: this.global,
        });
        // The candidate has to name back the very file it was built from.
        // That is false for a directory-based tool (it names a directory
        // instead, and `getFlatFilePath()` returns nothing), and false for a
        // flat one whose file name is not the stem plus `.md` — in which case
        // the file it does name is not the one enumerated here, and sweeping
        // it would delete an unrelated entry. Derived rather than declared, so
        // a tool that declares the name policy but does not actually flatten
        // still sweeps nothing.
        if (toolSkill.getFlatFilePath() !== filePath) {
          continue;
        }
        // Same ownership hook as the directory half. No tool declares both it
        // and a flat-name policy today; it is here so that adding an ownership
        // filter to a flattening tool takes effect on the sweep rather than
        // being quietly ignored.
        if (
          !(await this.isOwnedSkillDir({
            factory,
            outputRoot: this.outputRoot,
            relativeDirPath: root,
            dirName,
          }))
        ) {
          continue;
        }
        toolSkills.push(toolSkill);
      }
    }

    this.logger.debug(
      `Successfully loaded ${toolSkills.length} flat skill files for deletion under ` +
        `${roots.join(", ")}`,
    );
    return toolSkills;
  }

  /**
   * Implementation of abstract method from DirFeatureProcessor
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
      return skillsProcessorToolTargetsGlobal;
    }
    const projectTargets = skillsProcessorToolTargetsProject;
    if (!includeSimulated) {
      return projectTargets.filter(
        (target) => !skillsProcessorToolTargetsSimulated.includes(target),
      );
    }
    return projectTargets;
  }

  /**
   * Return the simulated tool targets
   */
  static getToolTargetsSimulated(): ToolTarget[] {
    return skillsProcessorToolTargetsSimulated;
  }

  /**
   * Convention section describing simulated skills, embedded into a tool's root
   * rule (e.g. AGENTS.md) by the rules feature. Returns an empty string when there
   * are no skills to list.
   *
   * The section's fixed prose is wrapped at 80 columns (markdownlint's MD013
   * default). The TOON skill list rows carry each skill's own name and
   * description and are left as encoded.
   */
  static getSimulatedConventionSection({
    skillList,
  }: {
    skillList?: Array<{ name: string; description: string; path: string }>;
  }): string {
    if (!skillList || skillList.length === 0) {
      return "";
    }

    const skillListWithAtPrefix = skillList.map((skill) => ({
      ...skill,
      path: `@${skill.path}`,
    }));
    const toonContent = encodeToonRecords({
      name: "skillList",
      records: skillListWithAtPrefix,
    });

    return `## Simulated Skills

Simulated skills are specialized capabilities that can be invoked to handle
specific types of tasks. When you determine that a skill would be helpful for
the current task, read the corresponding SKILL.md file and execute its
instructions.

${toonContent}`;
  }

  /**
   * Get the factory for a specific tool target.
   * This is a static version of the internal getFactory for external use.
   * @param target - The tool target. Must be a valid SkillsProcessorToolTarget.
   * @returns The factory for the target, or undefined if not found.
   */
  static getFactory(target: ToolTarget): ToolSkillFactory | undefined {
    // Validate that target is supported
    const result = v.safeParse(SkillsProcessorToolTargetSchema, target);
    if (!result.success) {
      return undefined;
    }
    return toolSkillFactories.get(result.data);
  }
}
