import { z } from "zod/mini";

import { CODEBUDDY_LOCAL_RULE_FILE_NAME } from "../../constants/codebuddy-paths.js";
import { CODEXCLI_PROJECT_DOC_MAX_BYTES } from "../../constants/codexcli-paths.js";
import { CRUSH_LOCAL_RULE_FILE_NAME } from "../../constants/crush-paths.js";
import { KIMI_CODE_PLUGIN_SYSTEM_PROMPT_MAX_BYTES } from "../../constants/plugin-paths.js";
import { QODER_LOCAL_RULE_FILE_NAME } from "../../constants/qoder-paths.js";
import { QWENCODE_LOCAL_RULE_FILE_NAME } from "../../constants/qwencode-paths.js";
import { REASONIX_LOCAL_RULE_FILE_NAME } from "../../constants/reasonix-paths.js";
import { XUM_LOCAL_RULE_FILE_NAME } from "../../constants/xum-paths.js";
import { ZERO_INSTRUCTION_FILE_MAX_BYTES } from "../../constants/zero-paths.js";
import { ToolFile } from "../../types/tool-file.js";
import { rulesProcessorToolTargetTuple } from "../../types/tool-target-tuples.js";
import { type Logger } from "../../utils/logger.js";
import { KiloMcp } from "../mcp/kilo-mcp.js";
import { MimocodeMcp } from "../mcp/mimocode-mcp.js";
import { OpencodeMcp } from "../mcp/opencode-mcp.js";
import { Opencodev1Mcp } from "../mcp/opencodev1-mcp.js";
import { AgentsmdSkill } from "../skills/agentsmd-skill.js";
import { RovodevSkill } from "../skills/rovodev-skill.js";
import { RulesyncSkill } from "../skills/rulesync-skill.js";
import { AgentsMdRule } from "./agentsmd-rule.js";
import { AiassistantRule } from "./aiassistant-rule.js";
import { AiderdeskRule } from "./aiderdesk-rule.js";
import { AmpRule } from "./amp-rule.js";
import { AntigravityCliRule } from "./antigravity-cli-rule.js";
import { AntigravityIdeRule } from "./antigravity-ide-rule.js";
import { AntigravityPluginRule } from "./antigravity-plugin-rule.js";
import { AugmentcodeLegacyRule } from "./augmentcode-legacy-rule.js";
import { AugmentcodePluginRule } from "./augmentcode-plugin-rule.js";
import { AugmentcodeRule } from "./augmentcode-rule.js";
import { BbRule } from "./bb-rule.js";
import { BobRule } from "./bob-rule.js";
import { ClaudecodeLegacyRule } from "./claudecode-legacy-rule.js";
import { ClaudecodeRule } from "./claudecode-rule.js";
import { ClineRule } from "./cline-rule.js";
import { CodebuddyRule } from "./codebuddy-rule.js";
import { CodebuffRule } from "./codebuff-rule.js";
import { CodewhaleRule } from "./codewhale-rule.js";
import { CodexcliRule, readCodexcliProjectDocMaxBytes } from "./codexcli-rule.js";
import { CommandcodeRule } from "./commandcode-rule.js";
import { ContinueRule } from "./continue-rule.js";
import { CopilotRule } from "./copilot-rule.js";
import { CopilotcliRule } from "./copilotcli-rule.js";
import { CortexcodeRule } from "./cortexcode-rule.js";
import { CrushRule } from "./crush-rule.js";
import { CursorRule } from "./cursor-rule.js";
import { DeepagentsRule } from "./deepagents-rule.js";
import { DeepcodeRule } from "./deepcode-rule.js";
import { DevinPluginRule } from "./devin-plugin-rule.js";
import { DevinRule } from "./devin-rule.js";
import { DshRule } from "./dsh-rule.js";
import { FactorydroidRule } from "./factorydroid-rule.js";
import { FreehandRule } from "./freehand-rule.js";
import { FxRule } from "./fx-rule.js";
import { GajaecodeRule } from "./gajaecode-rule.js";
import { GitlabduoRule } from "./gitlabduo-rule.js";
import { GooseRule } from "./goose-rule.js";
import { GrokbuildRule } from "./grokbuild-rule.js";
import { HermesagentRule } from "./hermesagent-rule.js";
import { ProjectInstructionBudget } from "./instruction-budget.js";
import { JcodeRule } from "./jcode-rule.js";
import { JunieRule } from "./junie-rule.js";
import { KiloRule } from "./kilo-rule.js";
import { KimiCodePluginRule } from "./kimi-code-plugin-rule.js";
import { KimiCodeRule } from "./kimi-code-rule.js";
import { KiroCliRule } from "./kiro-cli-rule.js";
import { KiroIdeRule } from "./kiro-ide-rule.js";
import { KiroRule } from "./kiro-rule.js";
import { MakiRule } from "./maki-rule.js";
import { MimocodeRule } from "./mimocode-rule.js";
import { MusecodeRule } from "./musecode-rule.js";
import { OmpRule } from "./omp-rule.js";
import { OpenclawRule } from "./openclaw-rule.js";
import { OpenCodeRule } from "./opencode-rule.js";
import { Opencodev1Rule } from "./opencodev1-rule.js";
import { OpenhandsRule } from "./openhands-rule.js";
import { PiRule } from "./pi-rule.js";
import { PoolRule } from "./pool-rule.js";
import { QoderRule } from "./qoder-rule.js";
import { QodercnRule } from "./qodercn-rule.js";
import { QwencodeRule } from "./qwencode-rule.js";
import { ReasonixRule } from "./reasonix-rule.js";
import { ReplitRule } from "./replit-rule.js";
import { RooRule } from "./roo-rule.js";
import { RovoRule } from "./rovo-rule.js";
import { RovodevRule } from "./rovodev-rule.js";
import { RulesyncRule } from "./rulesync-rule.js";
import { TabnineRule } from "./tabnine-rule.js";
import { TaktAssistantInitFiles } from "./takt-assistant-init-files.js";
import { TaktRule } from "./takt-rule.js";
import { TheiaRule } from "./theia-rule.js";
import {
  ToolRule,
  ToolRuleBuildLocalRootFileParams,
  ToolRuleExtraFixedFile,
  ToolRuleForDeletionParams,
  ToolRuleFromFileParams,
  ToolRuleFromRulesyncRuleParams,
  ToolRuleNestedFilePatterns,
  ToolRuleSettablePaths,
  ToolRuleSettablePathsGlobal,
} from "./tool-rule.js";
import { TraeRule } from "./trae-rule.js";
import { TraecnRule } from "./traecn-rule.js";
import { VibeRule } from "./vibe-rule.js";
import { WarpRule } from "./warp-rule.js";
import { WorkbuddyAiRule } from "./workbuddy-ai-rule.js";
import { WorkbuddyRule } from "./workbuddy-rule.js";
import { XumRule } from "./xum-rule.js";
import { ZcodeRule } from "./zcode-rule.js";
import { ZedRule } from "./zed-rule.js";
import { ZeroRule } from "./zero-rule.js";
import { ZoocodeRule } from "./zoocode-rule.js";

export type RulesProcessorToolTarget = (typeof rulesProcessorToolTargetTuple)[number];
export const RulesProcessorToolTargetSchema = z.enum(rulesProcessorToolTargetTuple);

/**
 * Rule discovery mode for determining how non-root rules are referenced.
 * - `auto`: Tool auto-discovers rules in a directory, no reference section needed
 * - `toon`: Tool requires explicit references using TOON format
 * - `claudecode-legacy`: Uses Claude Code specific reference format (legacy mode only)
 */
export type RuleDiscoveryMode = "auto" | "toon" | "claudecode-legacy";

/**
 * Type for skill class that can be used to build skill list.
 */
type SkillClassType = {
  isTargetedByRulesyncSkill: (rulesyncSkill: RulesyncSkill) => boolean;
  getSettablePaths: (options?: { global?: boolean }) => {
    relativeDirPath: string;
  };
};

/**
 * Configuration for additional convention paths embedded in the root rule (e.g. AGENTS.md).
 * Used for simulated features and for native subagents/skills when `ruleDiscoveryMode` is `toon`.
 */
type AdditionalConventionsConfig = {
  /** Whether the simulated command conventions are embedded */
  commands?: true;
  /** Whether the simulated subagent conventions are embedded */
  subagents?: true;
  /** Skill feature configuration */
  skills?: {
    skillClass: SkillClassType;
  };
};

/**
 * Integration contract that lets the rules feature register non-root rule paths
 * into a shared config without knowing its file format. The MCP feature
 * (kilo.jsonc, opencode.json) implements `fromInstructions`, and so does
 * `TaktAssistantInitFiles` (Takt's `assistant.init_files`).
 */
type McpInstructionsRegistrar = {
  fromInstructions(params: {
    outputRoot?: string;
    instructions: string[];
    /** UTF-8 byte length of each registered rule file, keyed by its path. */
    instructionByteLengths?: ReadonlyMap<string, number>;
    validate?: boolean;
    global?: boolean;
    logger?: Logger;
  }): Promise<ToolFile | null>;
};

type LocalRootMode = "separate-local-file" | "append-to-root";
export type RuleCollisionPolicy = "compose" | "fold" | "preserve";
/**
 * Factory entry for each tool rule class.
 * Stores the class reference and metadata for a tool.
 */
export type ToolRuleFactory = {
  class: {
    isTargetedByRulesyncRule(rulesyncRule: RulesyncRule): boolean;
    fromRulesyncRule(params: ToolRuleFromRulesyncRuleParams): ToolRule;
    fromFile(params: ToolRuleFromFileParams): Promise<ToolRule>;
    forDeletion(params: ToolRuleForDeletionParams): ToolRule;
    getSettablePaths(options?: {
      global?: boolean;
    }): ToolRuleSettablePaths | ToolRuleSettablePathsGlobal;
    /**
     * When present, this tool mirrors its generated root rule to a project-root
     * `AGENTS.md` (project scope only). Presence of this single method — not a
     * separate `meta` flag — is the source of truth for "this tool mirrors": it
     * returns one contract that bundles the mirror's generation and deletion so
     * the two cannot drift out of symmetry (a tool cannot define one without the
     * other). See {@link RovodevRule.getRootMirror}.
     */
    getRootMirror?(): {
      getMirrorFiles(params: {
        outputRoot: string;
        rootRule: ToolRule;
        content: string;
      }): ToolRule[];
      /** Both globs relative to the project root, which the processor passes as `cwd`. */
      getMirrorDeletionGlobs(): {
        primaryGlob: string;
        mirrorGlob: string;
      };
    };
    /**
     * Override where the `separate-local-file` glob points when the tool writes
     * its local file outside its root dir. Used for both import and deletion.
     * Relative to the project root, which the processor passes as `cwd`.
     * See {@link RovodevRule.getLocalRootFileGlob}.
     */
    getLocalRootFileGlob?(params: { fileName: string }): string;
    /**
     * Build the tool's separate personal local-root file. Required for a tool
     * whose `meta.localRootMode` is `separate-local-file`; a tool without it
     * emits and imports no local file. See {@link ClaudecodeRule.buildLocalRootFile}.
     */
    buildLocalRootFile?(params: ToolRuleBuildLocalRootFileParams): ToolRule;
    /**
     * Extra fixed-path files this tool manages beyond the root and non-root
     * rules (e.g. Pi's `APPEND_SYSTEM.md` system-prompt file). The RulesProcessor
     * enumerates these on import and deletion so they round-trip and stale files
     * are cleaned up when no rule targets them. See {@link PiRule.getExtraFixedFiles}.
     */
    getExtraFixedFiles?(params: { global?: boolean }): ToolRuleExtraFixedFile[];
    /**
     * Non-root rules a tool emits in global mode even though it has no global
     * non-root path, because the rule opts into a surface of its own that has
     * a home-directory scope. See {@link FactorydroidRule.isEmittedAsGlobalNonRootRule}.
     */
    isEmittedAsGlobalNonRootRule?(rulesyncRule: RulesyncRule): boolean;
    /**
     * Patterns for rule files this tool discovers by glob rather than at a fixed
     * path, used when the tool's scoping mechanism is the same file name repeated
     * in subdirectories (the AGENTS.md standard's nested files). Import-only:
     * the matches are hand-authored files outside any rulesync-owned directory,
     * so enumerating them for `--delete` would sweep away work rulesync never
     * wrote. See {@link AgentsMdRule.getNestedFilePatterns}.
     */
    getNestedFilePatterns?(): ToolRuleNestedFilePatterns;
    /**
     * Align the targeted rulesync rules with each other before conversion, when
     * one rule's frontmatter decides for the others (Pi's `pi.contextFile`).
     * Returns the aligned rules and the warnings generate prints about the
     * change. See {@link PiRule.alignRulesyncRules}.
     */
    alignRulesyncRules?(rules: RulesyncRule[]): { rules: RulesyncRule[]; warnings: string[] };
    /**
     * Warnings about rule frontmatter that does not do what it looks like it
     * does for this tool, checked while generating for this tool only. See
     * {@link QoderRule.getRuleOptionWarnings}.
     */
    getRuleOptionWarnings?(rules: RulesyncRule[]): string[];
    /**
     * Warnings `generate` (only) prints after looking at the project's files
     * for this tool, such as tool files a previous rulesync version wrote that
     * the tool no longer reads. Run once per output root and run, shared by
     * targets with the same hook. See `RulesProcessor.warnForGenerate` and
     * {@link QoderRule.getGenerateWarnings}.
     */
    getGenerateWarnings?(params: { outputRoot?: string; global?: boolean }): Promise<string[]>;
    /**
     * Why an imported tool rule must be skipped given the rulesync rules that
     * already exist, or `undefined` to import it: for a file generate writes
     * from source rules under other names, whose import would duplicate their
     * content. See {@link ClaudecodeRule.getImportSkipReasonForSourceRules}.
     */
    getImportSkipReasonForSourceRules?(params: {
      toolRule: ToolRule;
      sourceRules: RulesyncRule[];
    }): string | undefined;
    /**
     * Warnings about the generated tool rules that only this tool needs, printed
     * after the shared generate warnings and before the instruction budget
     * check. See {@link WarpRule.getGenerationWarnings}.
     */
    getGenerationWarnings?(params: {
      toolRules: ToolRule[];
      outputRoot: string;
      global: boolean;
    }): Promise<string[]>;
    /**
     * The warning for a discovered non-root file that import skips because the
     * tool reserves its path or another discovered file supersedes it, or
     * `undefined` to import it. `relativeFilePath` and
     * `scannedRelativeFilePaths` (every file found in the same scan) are
     * relative to the non-root directory. See
     * {@link RovodevRule.getNonRootImportSkipWarning} and
     * {@link AntigravityCliRule.getNonRootImportSkipWarning}.
     */
    getNonRootImportSkipWarning?(params: {
      relativeFilePath: string;
      nonRootRelativeDirPath: string;
      scannedRelativeFilePaths: string[];
    }): string | undefined;
  };
  meta: {
    /** File extension for the rule file */
    extension: "md" | "mdc";
    /**
     * Whether this tool supports project mode. Defaults to `true`; set it to
     * `false` for a global-only target whose project files another target
     * already writes (e.g. Codebuff reads the `agentsmd` target's `AGENTS.md`).
     */
    supportsProject?: boolean;
    /**
     * The tool reads the project root rule from a file another target writes
     * (OpenHands reads the `agentsmd` target's `AGENTS.md`), so this target
     * emits non-root rules only: root and `localRoot` rules are left out, and
     * no "missing root rule" warning is printed. Project scope only: in global
     * mode the root rule is converted as usual (AiderDesk writes it into its
     * global rules directory, since it reads no global `AGENTS.md`).
     */
    skipsRootRule?: boolean;
    /**
     * The tool also reads Claude Code's modular rules from the project's
     * `.claude/rules/` (Amp). When the `claudecode` target writes rules into
     * the same output root (see `getClaudecodeRulesCoTarget` in generate.ts
     * for when that counts), each non-root rule it writes there is left out of
     * this target's own non-root directory and root-file references, so the
     * tool does not load it twice. Project scope only.
     */
    readsClaudecodeRulesDir?: boolean;
    /** Whether this tool supports global (user scope) mode */
    supportsGlobal: boolean;
    /** How non-root rules are discovered or referenced */
    ruleDiscoveryMode: RuleDiscoveryMode;
    /**
     * Default discovery mode in global mode, when it differs from
     * `ruleDiscoveryMode` (e.g. the global non-root directory is auto-loaded
     * while the project one is referenced from the root file).
     */
    ruleDiscoveryModeGlobal?: RuleDiscoveryMode;
    /**
     * The global non-root directory is shared with files rulesync did not
     * write and is read only at its top level by the tool (e.g. Antigravity's
     * `~/.gemini/config/rules/`). Global import then scans only top-level
     * files (unless `nonRootImportGlob` says otherwise) and skips an unreadable
     * one with a warning instead of failing.
     */
    sharedGlobalNonRootDir?: boolean;
    /**
     * Glob (relative to the non-root directory) that import scans instead of
     * `**\/*.<extension>`, for a tool that reads its rules directory only at
     * the top level or also accepts another extension (e.g. oh-my-pi's
     * `.omp/rules/*.{md,mdc}`). Deletion keeps the default glob, so files
     * rulesync never writes (another extension) are left alone and nested
     * files from earlier generations are still cleaned up.
     */
    nonRootImportGlob?: string;
    /** Configuration for additional convention paths in the root rule */
    additionalConventions?: AdditionalConventionsConfig;
    /** How rules that resolve to the same output path are handled. */
    collisionPolicy?: RuleCollisionPolicy;
    /**
     * MCP feature that registers non-root rule paths into its shared config's
     * `instructions` key (project scope only); set when the tool does not
     * auto-load non-root rules. The root rule is auto-loaded and never registered.
     */
    mcpInstructionsRegistrar?: McpInstructionsRegistrar;
    /**
     * Whether the registrar also runs in global mode (the tool reads
     * `instructions` from its global config too, e.g. OpenCode's
     * `~/.config/opencode/opencode.json`). Off by default: some tools
     * auto-discover their global non-root directory (Kilo) and registering
     * there would be wrong.
     */
    mcpInstructionsRegistrarGlobal?: boolean;
    /** How a `localRoot: true` rule is materialized. Defaults to `append-to-root`. */
    localRootMode?: LocalRootMode;
    /** File name for the `separate-local-file` local-root file. */
    localRootFileName?: string;
    /**
     * Default byte budget the tool reads across the project instruction files
     * on one root-to-cwd chain before silently dropping the rest (Codex CLI's
     * `project_doc_max_bytes`, or the size past which Kimi Code ignores a
     * plugin's `SYSTEM.md`). Project scope only; generation warns when a
     * generated chain exceeds `bytes`, appending the tool-specific `remedy`.
     * When the tool lets a project raise the budget in its own config,
     * `readConfiguredBytes` returns that value (or `undefined` when unset), and
     * it replaces `bytes`; `configuredSource` names where it came from. A
     * configured value of `0` means the tool loads no project instruction
     * files at all (Codex's "project docs disabled"), and generation says so
     * instead of reporting the size. `defaultLimitHint` is appended only when
     * the default budget was used, e.g. to point out a budget set somewhere
     * rulesync does not read.
     */
    projectInstructionBudget?: ProjectInstructionBudget;
  };
};

/**
 * Factory Map mapping tool targets to their rule factories.
 * Using Map to preserve insertion order for consistent iteration.
 */
export const toolRuleFactories = new Map<RulesProcessorToolTarget, ToolRuleFactory>([
  [
    "agentsmd",
    {
      class: AgentsMdRule,
      meta: {
        extension: "md",
        supportsGlobal: false,
        ruleDiscoveryMode: "toon",
        collisionPolicy: "compose",
        additionalConventions: {
          commands: true,
          subagents: true,
          skills: { skillClass: AgentsmdSkill },
        },
      },
    },
  ],
  [
    "aiassistant",
    {
      class: AiassistantRule,
      meta: {
        extension: "md",
        // JetBrains AI Assistant auto-discovers every `.md` in `.aiassistant/rules/`,
        // so no reference section is injected into a root file (there is no root).
        supportsGlobal: false,
        ruleDiscoveryMode: "auto",
      },
    },
  ],
  [
    "aiderdesk",
    {
      class: AiderdeskRule,
      meta: {
        // Rules are plain Markdown files in `.aider-desk/rules/` (project) and
        // `~/.aider-desk/rules/` (global), which AiderDesk always loads (top
        // level only). In a project the root rule stays in the `agentsmd`
        // target's `AGENTS.md`, which AiderDesk loads on its own; there is no
        // global `AGENTS.md`, so in global mode the root rule is written into
        // the rules directory as `AGENTS.md`.
        // https://github.com/magiksoft/aider-desk/blob/main/docs-site/docs/configuration/project-specific-rules.md
        // https://github.com/magiksoft/aider-desk/blob/main/src/main/task/task.ts
        extension: "md",
        supportsGlobal: true,
        ruleDiscoveryMode: "auto",
        skipsRootRule: true,
        nonRootImportGlob: "*.md",
      },
    },
  ],
  [
    "amp",
    {
      class: AmpRule,
      meta: {
        // Amp reads a root `AGENTS.md` (project root or `~/.config/amp/AGENTS.md`
        // global) and `.agents/memories/*.md` non-root files referenced via TOON.
        // Subtree AGENTS.md files support `globs:` frontmatter and `@`-imports.
        // Amp also reads Claude Code's `.claude/rules/` at the workspace root
        // (`paths` works as `globs`), so a rule the `claudecode` target writes
        // there is not referenced twice.
        // https://ampcode.com/docs/customize/agents-md
        extension: "md",
        supportsGlobal: true,
        ruleDiscoveryMode: "toon",
        collisionPolicy: "compose",
        readsClaudecodeRulesDir: true,
      },
    },
  ],
  [
    "antigravity-cli",
    {
      class: AntigravityCliRule,
      meta: {
        // The Antigravity CLI loads non-root rules by itself — trigger-tagged
        // files under `.agents/rules/` (project) and `~/.gemini/config/rules/`
        // (global) — so the root context file (project `AGENTS.md`, global
        // `~/.gemini/GEMINI.md`) carries no reference block, matching
        // `antigravity-ide`, which writes the same project files under the
        // same flattened names (Antigravity scans `.agents/rules/` flat). A
        // directory-scoped rule (`agentsmd.subprojectPath`) goes to the
        // project-root `.agents/rules/`, limited to that subproject; legacy
        // `<dir>/.agents/rules/` files are imported via `getNestedFilePatterns`.
        extension: "md",
        supportsGlobal: true,
        ruleDiscoveryMode: "auto",
        sharedGlobalNonRootDir: true,
      },
    },
  ],
  [
    "antigravity-ide",
    {
      class: AntigravityIdeRule,
      meta: {
        // The Antigravity IDE auto-discovers rule files under `.agents/rules/`
        // (project) and `~/.gemini/config/rules/` (global, shared with
        // `antigravity-cli`), so no reference section is needed in the root rule.
        // A directory-scoped rule (`agentsmd.subprojectPath`) goes to the
        // project-root `.agents/rules/`, limited to that subproject; legacy
        // `<dir>/.agents/rules/` files are imported via `getNestedFilePatterns`.
        extension: "md",
        supportsGlobal: true,
        ruleDiscoveryMode: "auto",
        sharedGlobalNonRootDir: true,
      },
    },
  ],
  [
    "antigravity-plugin",
    {
      class: AntigravityPluginRule,
      meta: {
        extension: "md",
        supportsGlobal: false,
        ruleDiscoveryMode: "auto",
      },
    },
  ],
  [
    "augmentcode",
    {
      class: AugmentcodeRule,
      meta: {
        extension: "md",
        // Auggie loads `.md` and `.mdc` files from `.augment/rules/` and
        // `~/.augment/rules/`, recursively. Import reads both; generation and
        // deletion stay on `.md`, so a hand-written `.mdc` is never removed.
        // https://docs.augmentcode.com/cli/rules
        nonRootImportGlob: "**/*.{md,mdc}",
        supportsGlobal: true,
        ruleDiscoveryMode: "auto",
      },
    },
  ],
  [
    "augmentcode-legacy",
    {
      class: AugmentcodeLegacyRule,
      meta: {
        extension: "md",
        supportsGlobal: false,
        ruleDiscoveryMode: "toon",
      },
    },
  ],
  [
    "augmentcode-plugin",
    {
      // Auggie plugin bundles ship rules in `<plugin>/rules/`, read with the
      // same parser as `.augment/rules/`. https://docs.augmentcode.com/cli/plugins
      class: AugmentcodePluginRule,
      meta: {
        extension: "md",
        supportsGlobal: false,
        ruleDiscoveryMode: "auto",
      },
    },
  ],
  [
    "bob",
    {
      class: BobRule,
      meta: {
        // IBM Bob reads a root `AGENTS.md` (project) / `~/.bob/AGENTS.md`
        // (global) plus non-root `.bob/rules/*.md` files that are loaded
        // automatically (recursively, in alphabetical order) as plain
        // Markdown without frontmatter, so no reference section is needed.
        // https://bob.ibm.com/docs/ide/configuration/rules
        extension: "md",
        supportsGlobal: true,
        ruleDiscoveryMode: "auto",
      },
    },
  ],
  [
    "claudecode",
    {
      class: ClaudecodeRule,
      meta: {
        extension: "md",
        supportsGlobal: true,
        ruleDiscoveryMode: "auto",
        localRootMode: "separate-local-file",
        localRootFileName: "CLAUDE.local.md",
        // Several `claudecode.channel: loop` rules all resolve to the one
        // `.claude/loop.md`, so they concatenate in source order. No other
        // two claudecode rules share an output path.
        collisionPolicy: "compose",
      },
    },
  ],
  [
    "claudecode-legacy",
    {
      class: ClaudecodeLegacyRule,
      meta: {
        extension: "md",
        supportsGlobal: true,
        ruleDiscoveryMode: "claudecode-legacy",
        localRootMode: "separate-local-file",
        localRootFileName: "CLAUDE.local.md",
      },
    },
  ],
  [
    "cline",
    {
      class: ClineRule,
      meta: {
        // Project scope writes `.clinerules/*.md`; global scope writes the
        // cross-tool `~/.agents/AGENTS.md` root (Cline CLI v3.0.15+) plus
        // non-root modular rules under `~/Documents/Cline/Rules/`.
        extension: "md",
        supportsGlobal: true,
        ruleDiscoveryMode: "auto",
      },
    },
  ],
  [
    "codebuddy",
    {
      class: CodebuddyRule,
      meta: {
        // CodeBuddy Code's configuration surface mirrors Claude Code closely:
        // a root `CODEBUDDY.md` (project) / `~/.codebuddy/CODEBUDDY.md`
        // (global) plus non-root `.codebuddy/rules/*.md` files auto-loaded
        // without needing a reference section. Non-root frontmatter also
        // supports `description` and `alwaysApply`, closer to the Cursor rule
        // model than Claude Code's `paths`-only schema.
        // https://www.codebuddy.ai/docs/cli/memory
        // https://www.codebuddy.ai/docs/cli/codebuddy-dir
        extension: "md",
        supportsGlobal: true,
        ruleDiscoveryMode: "auto",
        localRootMode: "separate-local-file",
        localRootFileName: CODEBUDDY_LOCAL_RULE_FILE_NAME,
      },
    },
  ],
  [
    "codebuff",
    {
      class: CodebuffRule,
      meta: {
        // Codebuff (Freebuff) reads the project-root AGENTS.md, which the
        // `agentsmd` target already writes, so this target is global-only: it
        // writes the home-directory `~/.AGENTS.md`, the highest-priority name
        // the SDK's `loadUserKnowledgeFiles` looks for. There is no user-level
        // rules directory, so non-root rules fold into that single file.
        // https://github.com/CodebuffAI/freebuff/blob/main/sdk/src/run-state.ts
        extension: "md",
        supportsProject: false,
        supportsGlobal: true,
        ruleDiscoveryMode: "auto",
        collisionPolicy: "fold",
      },
    },
  ],
  [
    "codewhale",
    {
      class: CodewhaleRule,
      meta: {
        // Codewhale auto-loads the workspace-root AGENTS.md followed by every
        // `.codewhale/rules/*.md` file. The user-scoped `~/.codewhale/AGENTS.md`
        // has no companion rules directory, so global non-root rules fold into
        // that single file.
        // https://github.com/Hmbown/Codewhale/blob/main/docs/CONFIGURATION.md
        extension: "md",
        supportsGlobal: true,
        ruleDiscoveryMode: "auto",
        collisionPolicy: "fold",
      },
    },
  ],
  [
    "codexcli",
    {
      class: CodexcliRule,
      meta: {
        // Codex CLI reads the global `~/.codex/AGENTS.md` plus one `AGENTS.md`
        // per directory from the project root down to the cwd, so a
        // directory-scoped rule is emitted as a nested `<subprojectPath>/AGENTS.md`
        // while plain topic rules fold into the root file (mirrors pool/vibe).
        // The project files on one chain share `project_doc_max_bytes`
        // (32 KiB by default, `codex-rs/config/defaults.toml`); Codex truncates
        // the file that crosses it and skips the later ones without telling
        // the user, so generation warns instead. A budget of 0 disables
        // project docs entirely (`codex-rs/core/src/agents_md.rs`).
        // https://learn.chatgpt.com/docs/agent-configuration/agents-md
        extension: "md",
        supportsGlobal: true,
        ruleDiscoveryMode: "auto",
        collisionPolicy: "fold",
        projectInstructionBudget: {
          bytes: CODEXCLI_PROJECT_DOC_MAX_BYTES,
          remedy:
            "Codex CLI stops reading project `AGENTS.md` files once their combined size on the root-to-working-directory chain reaches `project_doc_max_bytes` (32 KiB by default): it silently truncates the file that crosses the limit and skips the files after it. " +
            "Move directory-scoped rules into nested `AGENTS.md` files with `agentsmd.subprojectPath` (or `deriveSubprojectPathFromGlobs: true` in rulesync.jsonc), trim the rules, or raise `project_doc_max_bytes` in `.codex/config.toml` (Codex reads that file only if the project is trusted).",
          readConfiguredBytes: readCodexcliProjectDocMaxBytes,
          configuredSource:
            "`project_doc_max_bytes` in `.codex/config.toml` (honored only if the project is trusted)",
          defaultLimitHint:
            "Rulesync does not read `~/.codex/config.toml`; ignore this warning if you already raised `project_doc_max_bytes` there.",
        },
      },
    },
  ],
  [
    "commandcode",
    {
      class: CommandcodeRule,
      meta: {
        // Command Code reads the project-root AGENTS.md and the user
        // ~/.commandcode/AGENTS.md; nested AGENTS.md files are only pulled in
        // lazily, so topic rules fold into the root file (mirrors codexcli).
        // https://commandcode.ai/docs/memory
        extension: "md",
        supportsGlobal: true,
        ruleDiscoveryMode: "auto",
        collisionPolicy: "fold",
      },
    },
  ],
  [
    "continue",
    {
      class: ContinueRule,
      meta: {
        // Continue reads the workspace-root `AGENTS.md` plus `.continue/rules/*.md`
        // files (frontmatter `globs` / `regex` / `alwaysApply`), and the same
        // rules directory under `~/.continue/` in global scope. It has no
        // user-level `AGENTS.md`, so the global root rule is written to
        // `~/.continue/rules/AGENTS.md` (mirrors the roo entry below).
        // https://docs.continue.dev/customize/deep-dives/rules
        extension: "md",
        supportsGlobal: true,
        ruleDiscoveryMode: "auto",
      },
    },
  ],
  [
    "copilot",
    {
      class: CopilotRule,
      meta: {
        extension: "md",
        supportsGlobal: true,
        ruleDiscoveryMode: "auto",
      },
    },
  ],
  [
    "copilotcli",
    {
      class: CopilotcliRule,
      meta: {
        extension: "md",
        supportsGlobal: true,
        ruleDiscoveryMode: "auto",
      },
    },
  ],
  [
    "cortexcode",
    {
      class: CortexcodeRule,
      meta: {
        // Cortex Code rules are project-only. Rulesync folds topic rules
        // into the project-root AGENTS.md, matching the codexcli target.
        // https://docs.snowflake.com/en/user-guide/cortex-code/cortex-code
        extension: "md",
        supportsGlobal: false,
        ruleDiscoveryMode: "auto",
        collisionPolicy: "fold",
      },
    },
  ],
  [
    "crush",
    {
      class: CrushRule,
      meta: {
        // Crush reads project context from the root CRUSH.md and a global
        // rules file from ~/.config/crush/CRUSH.md. It has no modular
        // non-root instructions directory, so topic rules fold into the root
        // file (mirrors zcode/codexcli).
        //
        // `defaultContextPaths` also lists `CRUSH.local.md` (and its lower- and
        // title-cased spellings) next to the shared file, so a localRoot rule
        // gets its own file instead of being folded in — folding a personal
        // rule into the committed `CRUSH.md` is what the separate file exists
        // to avoid.
        // https://github.com/charmbracelet/crush/blob/main/internal/config/config.go
        extension: "md",
        supportsGlobal: true,
        ruleDiscoveryMode: "auto",
        collisionPolicy: "fold",
        localRootMode: "separate-local-file",
        localRootFileName: CRUSH_LOCAL_RULE_FILE_NAME,
      },
    },
  ],
  [
    "cursor",
    {
      class: CursorRule,
      meta: {
        extension: "mdc",
        supportsGlobal: false,
        ruleDiscoveryMode: "auto",
      },
    },
  ],
  [
    "deepagents",
    {
      class: DeepagentsRule,
      meta: {
        extension: "md",
        // dcode reads user-level context from `~/.deepagents/<agent_name>/AGENTS.md`.
        supportsGlobal: true,
        ruleDiscoveryMode: "auto",
        collisionPolicy: "fold",
      },
    },
  ],
  [
    "factorydroid",
    {
      class: FactorydroidRule,
      meta: {
        // Factory Droid commands, subagents (custom droids), and skills are all
        // native now, so no simulated additionalConventions are needed (mirrors
        // how native tools like claudecode are wired). Non-root rules are still
        // referenced via TOON.
        extension: "md",
        supportsGlobal: true,
        ruleDiscoveryMode: "toon",
        collisionPolicy: "compose",
      },
    },
  ],
  [
    "freehand",
    {
      class: FreehandRule,
      meta: {
        // Freehand reads the shared project `AGENTS.md` files (root down to the
        // current directory), which the `agentsmd` target already writes, so
        // this target is global-only: it writes the user file
        // `~/.freehand/AGENTS.md` (or `$FREEHAND_HOME/AGENTS.md`). There is no
        // user rules directory, so non-root rules fold into that file.
        // https://github.com/microsoft/FreeHand/blob/v0.1.6/docs/usage.md#what-the-model-is-given
        extension: "md",
        supportsProject: false,
        supportsGlobal: true,
        ruleDiscoveryMode: "auto",
        collisionPolicy: "fold",
      },
    },
  ],
  [
    "fx",
    {
      class: FxRule,
      meta: {
        // fx reads the shared project `AGENTS.md` files (root and nested),
        // which the `agentsmd` target already writes, so this target is
        // global-only: it writes the user file `~/.fx/AGENTS.md`. There is no
        // user rules directory, so non-root rules fold into that file.
        // https://fx.sh/docs/configure-fx/project-instructions.md
        extension: "md",
        supportsProject: false,
        supportsGlobal: true,
        ruleDiscoveryMode: "auto",
        collisionPolicy: "fold",
      },
    },
  ],
  [
    "jcode",
    {
      // jcode appends `.jcode/prompt-overlay.md` (project) and
      // `~/.jcode/prompt-overlay.md` (user) to its system prompt after
      // `AGENTS.md`. There is no rules directory, so topic rules fold into
      // that single file.
      // https://github.com/1jehuang/jcode/blob/master/docs/SYSTEM_PROMPT_CONFIG.md
      class: JcodeRule,
      meta: {
        extension: "md",
        supportsGlobal: true,
        ruleDiscoveryMode: "auto",
        collisionPolicy: "fold",
      },
    },
  ],
  [
    "goose",
    {
      // Goose reads the `.goosehints` / `AGENTS.md` instruction-file family
      // natively (working dir up to the repo root plus nested directories it
      // touches) but never the `.goose/memories/` tree, which belongs to the
      // separate Memory extension and is not auto-loaded as session context.
      // Non-root rules are therefore folded into the single root `.goosehints`
      // below (same handling as warp / deepagents).
      class: GooseRule,
      meta: {
        extension: "md",
        supportsGlobal: true,
        ruleDiscoveryMode: "auto",
        collisionPolicy: "fold",
      },
    },
  ],
  [
    "hermesagent",
    {
      class: HermesagentRule,
      meta: {
        extension: "md",
        supportsGlobal: false,
        ruleDiscoveryMode: "auto",
        collisionPolicy: "fold",
      },
    },
  ],
  [
    "gitlabduo",
    {
      // GitLab Duo CLI reads one custom rules file, `.gitlab/duo/chat-rules.md`
      // in the project and `~/.gitlab/duo/chat-rules.md` for the user, with no
      // rules directory, so topic rules fold into it.
      // https://docs.gitlab.com/user/duo_agent_platform/customize/custom_rules/
      class: GitlabduoRule,
      meta: {
        extension: "md",
        supportsGlobal: true,
        ruleDiscoveryMode: "toon",
        collisionPolicy: "fold",
      },
    },
  ],
  [
    "grokbuild",
    {
      // Grok Build reads the AGENTS.md instruction-file family natively
      // (root/subdir AGENTS.md + global ~/.grok/AGENTS.md) and scans a rules
      // directory beside it — `.grok/rules/` per project directory and
      // `~/.grok/rules/` in the home scope — so a topic rule keeps its own file
      // rather than being folded into the root one.
      class: GrokbuildRule,
      meta: {
        extension: "md",
        supportsGlobal: true,
        ruleDiscoveryMode: "auto",
      },
    },
  ],
  [
    "junie",
    {
      // Junie CLI resolves project guidelines first-match-wins:
      // `.junie/AGENTS.md` → root `AGENTS.md` combined with `.junie/playbook.md`
      // and every `.junie/rules/*.md` → legacy guidelines. The multi-file
      // branch is unreachable while `.junie/AGENTS.md` exists, because that
      // file is used exclusively and nothing is combined with it. Junie also
      // reads no `.junie/memories/` directory and documents no `@`-reference
      // mechanism, so non-root rules are folded into the single root
      // `.junie/AGENTS.md` (same handling as warp / deepagents). See the
      // JunieRule class doc for the full rationale.
      class: JunieRule,
      meta: {
        extension: "md",
        supportsGlobal: true,
        ruleDiscoveryMode: "auto",
        collisionPolicy: "fold",
      },
    },
  ],
  [
    "kilo",
    {
      class: KiloRule,
      meta: {
        extension: "md",
        supportsGlobal: true,
        ruleDiscoveryMode: "auto",
        mcpInstructionsRegistrar: KiloMcp,
        collisionPolicy: "compose",
      },
    },
  ],
  [
    "kimi-code",
    {
      class: KimiCodeRule,
      meta: {
        extension: "md",
        supportsGlobal: true,
        ruleDiscoveryMode: "auto",
        collisionPolicy: "fold",
      },
    },
  ],
  [
    "kimi-code-plugin",
    {
      // A Kimi Code plugin contributes one instructions file, `<plugin>/SYSTEM.md`
      // (referenced by `systemPromptPath`), so topic rules fold into it. Kimi
      // ignores the whole file once it exceeds 32 KiB, so generation warns.
      // https://github.com/MoonshotAI/kimi-code/blob/%40moonshot-ai/kimi-code%402.1.1/docs/en/customization/plugins.md
      class: KimiCodePluginRule,
      meta: {
        extension: "md",
        supportsGlobal: false,
        ruleDiscoveryMode: "auto",
        collisionPolicy: "fold",
        projectInstructionBudget: {
          bytes: KIMI_CODE_PLUGIN_SYSTEM_PROMPT_MAX_BYTES,
          remedy:
            "Kimi Code ignores a plugin's `systemPromptPath` file larger than 32 KiB entirely, reporting it only in the plugin diagnostics, so none of these rules would reach the model. " +
            "Trim the rules or exclude some from the `kimi-code-plugin` target.",
        },
      },
    },
  ],
  [
    "kiro",
    {
      class: KiroRule,
      meta: {
        extension: "md",
        // Global steering lives under `~/.kiro/steering/` (root rule as
        // `product.md`), per the `KIRO_HOME` layout.
        supportsGlobal: true,
        ruleDiscoveryMode: "toon",
      },
    },
  ],
  [
    "kiro-cli",
    {
      class: KiroCliRule,
      meta: {
        extension: "md",
        supportsGlobal: true,
        ruleDiscoveryMode: "toon",
      },
    },
  ],
  [
    "kiro-ide",
    {
      class: KiroIdeRule,
      meta: {
        extension: "md",
        supportsGlobal: true,
        ruleDiscoveryMode: "toon",
      },
    },
  ],
  [
    "maki",
    {
      // Maki reads the shared project-root `AGENTS.md` (first of the
      // `AGENTS.md` / `CLAUDE.md` / ... family per directory) and the user
      // `~/.config/maki/AGENTS.md`. There is no rules directory, so topic
      // rules fold into the single file.
      // https://maki.sh/docs/context/
      class: MakiRule,
      meta: {
        extension: "md",
        supportsGlobal: true,
        ruleDiscoveryMode: "auto",
        collisionPolicy: "fold",
      },
    },
  ],
  [
    "mimocode",
    {
      class: MimocodeRule,
      meta: {
        extension: "md",
        supportsGlobal: true,
        ruleDiscoveryMode: "toon",
        mcpInstructionsRegistrar: MimocodeMcp,
        // MiMo Code (an OpenCode fork) reads `instructions` from the global
        // `~/.config/mimocode/mimocode.jsonc` too, so global non-root rules
        // are registered there (as `~/`-rooted paths).
        mcpInstructionsRegistrarGlobal: true,
        collisionPolicy: "compose",
      },
    },
  ],
  [
    "musecode",
    {
      class: MusecodeRule,
      meta: {
        // Muse Code reads the shared project-root `AGENTS.md` (preferred over
        // `CLAUDE.md`) and has no modular non-root instruction directory, so
        // topic rules fold into the root file (mirrors codexcli). The global
        // rules path is undocumented, so global scope is not supported.
        // https://dev.meta.ai/docs/muse-code/configuration.md
        extension: "md",
        supportsGlobal: false,
        ruleDiscoveryMode: "auto",
        collisionPolicy: "fold",
      },
    },
  ],
  [
    "gajaecode",
    {
      class: GajaecodeRule,
      meta: {
        // Gajae-Code loads `.gjc/AGENTS.md` plus `.gjc/rules/*.{md,mdc}`
        // natively, and `~/.gjc/agent/AGENTS.md` plus
        // `~/.gjc/agent/rules/*.{md,mdc}` globally, like oh-my-pi.
        // https://github.com/Yeachan-Heo/gajae-code/blob/main/docs/rulebook-matching-pipeline.md
        extension: "md",
        nonRootImportGlob: "*.{md,mdc}",
        supportsGlobal: true,
        ruleDiscoveryMode: "auto",
      },
    },
  ],
  [
    "omp",
    {
      class: OmpRule,
      meta: {
        // oh-my-pi loads `.omp/AGENTS.md` plus `.omp/rules/*.{md,mdc}`
        // natively, and `~/.omp/agent/AGENTS.md` plus
        // `~/.omp/agent/rules/*.{md,mdc}` globally.
        // https://github.com/can1357/oh-my-pi/blob/main/docs/context-files.md
        extension: "md",
        // The rules directory is read non-recursively, as `*.md` and `*.mdc`
        // (`loadRules` in `packages/coding-agent/src/discovery/builtin.ts`).
        nonRootImportGlob: "*.{md,mdc}",
        supportsGlobal: true,
        ruleDiscoveryMode: "auto",
      },
    },
  ],
  [
    "opencode",
    {
      class: OpenCodeRule,
      meta: {
        extension: "md",
        supportsGlobal: true,
        ruleDiscoveryMode: "toon",
        mcpInstructionsRegistrar: OpencodeMcp,
        // OpenCode reads `instructions` from the global
        // `~/.config/opencode/opencode.json` too, so global non-root rules are
        // generated and registered instead of being dropped.
        mcpInstructionsRegistrarGlobal: true,
        collisionPolicy: "compose",
      },
    },
  ],
  [
    "opencodev1",
    {
      class: Opencodev1Rule,
      meta: {
        extension: "md",
        supportsGlobal: true,
        ruleDiscoveryMode: "toon",
        mcpInstructionsRegistrar: Opencodev1Mcp,
        // OpenCode reads `instructions` from the global
        // `~/.config/opencode/opencode.json` too, so global non-root rules are
        // generated and registered instead of being dropped.
        mcpInstructionsRegistrarGlobal: true,
        collisionPolicy: "compose",
      },
    },
  ],
  [
    "openclaw",
    {
      class: OpenclawRule,
      meta: {
        // OpenClaw injects the agent workspace's `AGENTS.md`
        // (`~/.openclaw/workspace/AGENTS.md`) into every session and appends
        // the execution folder's `AGENTS.md` as project context. It documents
        // no per-directory walk, so topic rules fold into the root file
        // (mirrors zcode). Over-long files are truncated with a notice in the
        // prompt (`bootstrapMaxChars`, 20,000 characters per file by default;
        // `bootstrapTotalMaxChars`, 60,000 in total) rather than dropped
        // silently, so no instruction budget warning is emitted.
        // https://docs.openclaw.ai/concepts/system-prompt
        extension: "md",
        supportsGlobal: true,
        ruleDiscoveryMode: "auto",
        collisionPolicy: "fold",
      },
    },
  ],
  [
    "openhands",
    {
      class: OpenhandsRule,
      meta: {
        // Non-root rules are legacy OpenHands skill files under
        // `.openhands/skills/rules/`, with `paths:` for path-triggered rules.
        // The root rule stays in the `agentsmd` target's `AGENTS.md`, which
        // OpenHands loads on its own. User-level skills have no root file
        // rulesync could pair them with, so the target is project-only.
        // https://docs.openhands.dev/overview/skills/path
        extension: "md",
        supportsGlobal: false,
        ruleDiscoveryMode: "auto",
        skipsRootRule: true,
      },
    },
  ],
  [
    "pi",
    {
      class: PiRule,
      meta: {
        extension: "md",
        supportsGlobal: true,
        ruleDiscoveryMode: "auto",
        collisionPolicy: "fold",
      },
    },
  ],
  [
    "pool",
    {
      class: PoolRule,
      meta: {
        // Pool (Poolside's coding agent) reads personal, project, and nested
        // per-directory `AGENTS.md` files — the project root plus every
        // `AGENTS.md` from the repository root down through the working
        // directory — so a directory-scoped rule is emitted as a nested
        // `<subprojectPath>/AGENTS.md` while plain topic rules fold into the
        // root file (mirrors vibe).
        // https://docs.poolside.ai/agent-instructions
        extension: "md",
        supportsGlobal: true,
        ruleDiscoveryMode: "auto",
        collisionPolicy: "fold",
      },
    },
  ],
  [
    "qoder",
    {
      class: QoderRule,
      meta: {
        // Qoder reads the project-root `AGENTS.md` (plus the per-machine
        // `AGENTS.local.md` overlay) and auto-loads `.qoder/rules/**/*.md` by
        // their `trigger` frontmatter; the user scope mirrors it under
        // `~/.qoder/`. Directory-scoped rules (`agentsmd.subprojectPath`) go to
        // `.qoder/rules/<dir>/`, since Qoder reads project rules only from the
        // root `.qoder/rules/` (legacy `<dir>/.qoder/rules/` files are still
        // imported via `getNestedFilePatterns`).
        // Commands, subagents and skills are native, so no
        // simulated additionalConventions are needed.
        // https://docs.qoder.com/en/cli/04-extending-qoder-cli/memory
        extension: "md",
        supportsGlobal: true,
        ruleDiscoveryMode: "auto",
        localRootMode: "separate-local-file",
        localRootFileName: QODER_LOCAL_RULE_FILE_NAME,
      },
    },
  ],
  [
    "qodercn",
    {
      class: QodercnRule,
      meta: {
        // Qoder CN (CLI CN and the desktop app) reads the same project files as
        // Qoder; the user scope lives under `~/.qoder-cn/` instead.
        // https://docs.qoder.cn/cli/memory
        extension: "md",
        supportsGlobal: true,
        ruleDiscoveryMode: "auto",
        localRootMode: "separate-local-file",
        localRootFileName: QODER_LOCAL_RULE_FILE_NAME,
      },
    },
  ],
  [
    "qwencode",
    {
      class: QwencodeRule,
      meta: {
        extension: "md",
        supportsGlobal: true,
        // Qwen Code natively auto-discovers Markdown rule files under
        // `.qwen/rules/` (project) and `~/.qwen/rules/` (global) and injects
        // them by path, so the root `QWEN.md` must not carry a reference block
        // to the non-root rules (mirrors how cursor/antigravity are wired).
        ruleDiscoveryMode: "auto",
        // Qwen Code v0.16.2 loads the personal `.qwen/QWEN.local.md` after the
        // shared QWEN.md, so a localRoot rule gets its own file there.
        localRootMode: "separate-local-file",
        localRootFileName: QWENCODE_LOCAL_RULE_FILE_NAME,
        // Qwen Code subagents are native (Markdown + YAML frontmatter under
        // `.qwen/agents/`), so this mirrors how claudecode is wired.
        additionalConventions: {
          subagents: true,
        },
      },
    },
  ],
  [
    "reasonix",
    {
      class: ReasonixRule,
      meta: {
        // Reasonix reads the root `REASONIX.md` (project root or
        // `~/.reasonix/REASONIX.md` global) and has no modular non-root
        // instruction directory, so topic rules fold into the root file
        // (mirrors codexcli) — except directory-scoped rules
        // (`agentsmd.subprojectPath`), which Context Engine v2 (v1.18.0) loads
        // per-directory and are emitted as nested `<dir>/REASONIX.md` files
        // (imported back via `getNestedFilePatterns`). A `localRoot` rule goes
        // to the uncommitted `REASONIX.local.md` Reasonix loads beside it.
        extension: "md",
        supportsGlobal: true,
        ruleDiscoveryMode: "auto",
        collisionPolicy: "fold",
        localRootMode: "separate-local-file",
        localRootFileName: REASONIX_LOCAL_RULE_FILE_NAME,
      },
    },
  ],
  [
    "replit",
    {
      class: ReplitRule,
      meta: {
        extension: "md",
        supportsGlobal: false,
        ruleDiscoveryMode: "auto",
      },
    },
  ],
  [
    "roo",
    {
      // Roo subagents are native now (aggregated into `.roomodes`), so no
      // simulated `additionalConventions.subagents` block is needed — mirrors
      // how native subagent tools like claudecode are wired.
      //
      // Roo also reads user-scope rules from `~/.roo/rules/` (loaded before
      // workspace `.roo/rules/`), so global mode emits the same non-root
      // directory under the home directory.
      // @see https://roocodeinc.github.io/Roo-Code/features/custom-instructions
      class: RooRule,
      meta: {
        extension: "md",
        supportsGlobal: true,
        ruleDiscoveryMode: "auto",
        // Roo loads `AGENTS.local.md` from the workspace root for personal,
        // gitignored overrides (v3.47.0; verified at the final v3.54.0 tag),
        // so a localRoot rule gets its own file instead of being folded into
        // the checked-in AGENTS.md — mirrors the rovodev entry below.
        localRootMode: "separate-local-file",
        localRootFileName: "AGENTS.local.md",
      },
    },
  ],
  [
    "rovo",
    {
      class: RovoRule,
      meta: {
        // Rovo CLI, the successor to Rovo Dev CLI, keeps user memory in
        // `~/.rovo/AGENTS.md` (its migration guide copies `~/.rovodev/AGENTS.md`
        // there). Atlassian has not documented which project folder it reads,
        // so this target is global-only and project output stays with `rovodev`.
        // https://community.atlassian.com/forums/discussion/3315222/introducing-rovo-cli-beta
        extension: "md",
        supportsProject: false,
        supportsGlobal: true,
        ruleDiscoveryMode: "toon",
      },
    },
  ],
  [
    "rovodev",
    {
      class: RovodevRule,
      meta: {
        extension: "md",
        supportsGlobal: true,
        ruleDiscoveryMode: "toon",
        additionalConventions: {
          subagents: true,
          skills: { skillClass: RovodevSkill },
        },
        localRootMode: "separate-local-file",
        localRootFileName: "AGENTS.local.md",
      },
    },
  ],
  [
    "zoocode",
    {
      // Zoo Code (community continuation of Roo Code) keeps Roo's `.roo/`
      // layout and rule semantics, including the AGENTS.local.md local-root
      // file — see the roo entry above.
      class: ZoocodeRule,
      meta: {
        extension: "md",
        supportsGlobal: true,
        ruleDiscoveryMode: "auto",
        localRootMode: "separate-local-file",
        localRootFileName: "AGENTS.local.md",
      },
    },
  ],
  [
    "tabnine",
    {
      class: TabnineRule,
      meta: {
        // Tabnine CLI loads a root `TABNINE.md` (project) and, for the user
        // scope, `~/.tabnine/agent/TABNINE.md`. Non-root rules become
        // guideline files under `.tabnine/guidelines/` (read by the Tabnine
        // IDE agent, not auto-loaded by the CLI), so the root file lists them
        // in a TOON reference table.
        // https://docs.tabnine.com/main/getting-started/tabnine-cli/features/settings
        // https://docs.tabnine.com/main/getting-started/tabnine-agent/guidelines
        extension: "md",
        supportsGlobal: true,
        ruleDiscoveryMode: "toon",
      },
    },
  ],
  [
    "takt",
    {
      class: TaktRule,
      meta: {
        extension: "md",
        supportsGlobal: true,
        ruleDiscoveryMode: "auto",
        // No `additionalConventions` here: TAKT does not synthesize a root
        // overview rule (TaktRule.fromRulesyncRule always emits non-root files),
        // so the conventions block would never be rendered anywhere.
        // Takt's interactive assistant reads no instruction file on its own;
        // the policy facets are registered in `assistant.init_files` of the
        // project config (project-only upstream, so not in global mode).
        mcpInstructionsRegistrar: TaktAssistantInitFiles,
      },
    },
  ],
  [
    "theia",
    {
      class: TheiaRule,
      meta: {
        // Theia AI reads the workspace-root AGENTS.md only (no nested files,
        // no CLAUDE.md fallback, no user-scoped rule file), so rules are
        // project-only and topic rules fold into the root file (mirrors
        // cortexcode).
        // https://theia-ide.org/docs/user_ai/
        extension: "md",
        supportsGlobal: false,
        ruleDiscoveryMode: "auto",
        collisionPolicy: "fold",
      },
    },
  ],
  [
    "trae",
    {
      // Trae auto-loads every `.trae/rules/*.md` file by its Cursor-style
      // `alwaysApply` / `description` / `globs` frontmatter and has no root
      // rule file, so every rule lands there (mirrors cursor) — except
      // directory-scoped rules (`agentsmd.subprojectPath`), which go to
      // `<dir>/.trae/rules/` (imported back via `getNestedFilePatterns`). Commands,
      // subagents and skills need no simulation: Trae has native commands,
      // subagents and skills. Global rules go to `~/.trae/user_rules/*.md`,
      // a directory Trae's rule loader reads recursively with the same
      // frontmatter; the docs give only the path.
      // https://docs.trae.ai/ide/rules?_lang=en
      class: TraeRule,
      meta: {
        extension: "md",
        supportsGlobal: true,
        ruleDiscoveryMode: "auto",
        // `~/.trae/user_rules/` also holds rules from Trae's settings UI, so a
        // global import skips an unreadable file with a warning instead of
        // failing. Trae's loader reads `.trae/rules/` and `~/.trae/user_rules/`
        // down to three subfolder levels, which the import glob mirrors (it
        // also overrides the top-level-only scan of a shared directory).
        sharedGlobalNonRootDir: true,
        nonRootImportGlob: "{*,*/*,*/*/*,*/*/*/*}.md",
      },
    },
  ],
  [
    "traecn",
    {
      // TRAE CN reads the same project `.trae/rules/` tree as Trae. User rules
      // live under `~/.trae-cn/user_rules/` because the CN build's
      // dataFolderName is `.trae-cn`.
      // https://docs.trae.cn/ide_rules
      class: TraecnRule,
      meta: {
        extension: "md",
        supportsGlobal: true,
        ruleDiscoveryMode: "auto",
        sharedGlobalNonRootDir: true,
        nonRootImportGlob: "{*,*/*,*/*/*,*/*/*/*}.md",
      },
    },
  ],
  [
    "vibe",
    {
      class: VibeRule,
      meta: {
        // Vibe loads project AGENTS.md from the trusted working tree and
        // user-level AGENTS.md from ~/.vibe/AGENTS.md. It has no modular
        // non-root instruction directory, so topic rules fold into the root
        // file (mirrors reasonix/codexcli) — except directory-scoped rules
        // (`agentsmd.subprojectPath`), which Vibe's harness manager loads by
        // walking the directories above the file being read, and which are
        // emitted as nested `<dir>/AGENTS.md` files (imported back via
        // `getNestedFilePatterns`).
        extension: "md",
        supportsGlobal: true,
        ruleDiscoveryMode: "auto",
        collisionPolicy: "fold",
      },
    },
  ],
  [
    "warp",
    {
      class: WarpRule,
      meta: {
        // Warp reads project rules from the root AGENTS.md and a global rules
        // file from ~/.agents/AGENTS.md (also used from remote hosts in SSH
        // sessions). It has no modular non-root instruction directory, so topic
        // rules fold into the root file — except directory-scoped rules
        // (`agentsmd.subprojectPath`), which Warp applies while working in that
        // subdirectory and which are emitted as nested `<dir>/AGENTS.md` files
        // (imported back via `getNestedFilePatterns`; mirrors pool/vibe).
        // https://docs.warp.dev/agents/capabilities/rules/
        // https://docs.warp.dev/terminal/settings/file-locations/
        // `auto`: the nested files are loaded by Warp itself, so the root file
        // carries no reference list pointing at them.
        extension: "md",
        supportsGlobal: true,
        ruleDiscoveryMode: "auto",
        collisionPolicy: "fold",
      },
    },
  ],
  [
    "xum",
    {
      class: XumRule,
      meta: {
        // Xum (formerly Mux) reads the Xum-dedicated `.xum/AGENTS.md` (project)
        // and `~/.xum/AGENTS.md` (user) on top of the shared root `AGENTS.md`,
        // which the `agentsmd` target writes. There is no rules directory, so
        // topic rules fold into that single file. The personal
        // `.xum/AGENTS.local.md` overlay beside it takes a localRoot rule.
        // https://xum.cdr.dev/agents/instruction-files
        extension: "md",
        supportsGlobal: true,
        ruleDiscoveryMode: "auto",
        collisionPolicy: "fold",
        localRootMode: "separate-local-file",
        localRootFileName: XUM_LOCAL_RULE_FILE_NAME,
      },
    },
  ],
  [
    "devin",
    {
      class: DevinRule,
      meta: {
        extension: "md",
        // The root rule goes to the project-root `AGENTS.md` (the file Devin
        // CLI/Local reads); non-root rules live under `.devin/rules/*.md`
        // (Devin Desktop Cascade). Global scope mirrors that: a plain
        // `~/.config/devin/AGENTS.md` root plus per-rule `~/.devin/rules/*.md`.
        supportsGlobal: true,
        ruleDiscoveryMode: "auto",
        // No additionalConventions.skills needed: Devin auto-discovers skills
        // from .devin/skills/ (project) and ~/.config/devin/skills/ (global).
        //
        // Personal instructions go to `AGENTS.local.md` beside the root
        // `AGENTS.md`, which Devin loads "alongside AGENTS.md with the same
        // always-on behavior" and documents as gitignored. Without this they
        // were concatenated into the committed `AGENTS.md` by the
        // `append-to-root` default, i.e. shared with collaborators — the
        // opposite of what upstream documents.
        // @see https://docs.devin.ai/cli/extensibility/rules
        localRootMode: "separate-local-file",
        localRootFileName: "AGENTS.local.md",
      },
    },
  ],
  [
    "devin-plugin",
    {
      // Devin plugin bundles ship the root rule as an always-on
      // `<plugin>/AGENTS.md` and triggered rules in `<plugin>/rules/`, read
      // with the same `trigger` frontmatter as `.devin/rules/`.
      // https://docs.devin.ai/cli/extensibility/plugins/overview
      class: DevinPluginRule,
      meta: {
        extension: "md",
        supportsGlobal: false,
        ruleDiscoveryMode: "auto",
      },
    },
  ],
  [
    "zcode",
    {
      class: ZcodeRule,
      meta: {
        // ZCode reads exactly two instruction files, the workspace `AGENTS.md`
        // at the project root and the user `~/.zcode/AGENTS.md`. It documents
        // that it does not merge `AGENTS.md` across directory levels and does
        // not scan child directories, so there is no modular non-root surface
        // and topic rules fold into the root file (mirrors musecode).
        // https://zcode.z.ai/en/docs/agents
        extension: "md",
        supportsGlobal: true,
        ruleDiscoveryMode: "auto",
        collisionPolicy: "fold",
      },
    },
  ],
  [
    "workbuddy",
    {
      class: WorkbuddyRule,
      meta: {
        // WorkBuddy's user loader reads `~/.workbuddy/CODEBUDDY.md` and does not
        // read `~/.workbuddy/AGENTS.md`. The project `CODEBUDDY.md` is the
        // `codebuddy` target, so this target is global-only.
        extension: "md",
        supportsProject: false,
        supportsGlobal: true,
        ruleDiscoveryMode: "auto",
        collisionPolicy: "fold",
      },
    },
  ],
  [
    "workbuddy-ai",
    {
      class: WorkbuddyAiRule,
      meta: {
        // WorkBuddy AI is the English build. Same `CODEBUDDY.md` file, profile
        // directory `~/.workbuddy-ai`.
        extension: "md",
        supportsProject: false,
        supportsGlobal: true,
        ruleDiscoveryMode: "auto",
        collisionPolicy: "fold",
      },
    },
  ],
  [
    "zero",
    {
      class: ZeroRule,
      meta: {
        // Zero reads the first of `AGENTS.md`, `ZERO.md` and `.zero/AGENTS.md`
        // per directory (git root to cwd) and a user `<config dir>/zero/ZERO.md`.
        // rulesync writes `ZERO.md`; topic rules and `localRoot` rules fold into
        // it, since `.zero/AGENTS.md` is shadowed by `ZERO.md` on the same level.
        // https://github.com/Twigpine/zero/blob/main/docs/EXTENDING.md
        extension: "md",
        supportsGlobal: true,
        ruleDiscoveryMode: "auto",
        collisionPolicy: "fold",
        projectInstructionBudget: {
          bytes: ZERO_INSTRUCTION_FILE_MAX_BYTES,
          remedy:
            "Zero caps each instruction file at 8 KiB and silently drops everything past the cap. " +
            "Trim the rules or exclude some from the `zero` target.",
        },
      },
    },
  ],
  [
    "zed",
    {
      class: ZedRule,
      meta: {
        // Zed reads a single project rules file (`.rules`) and a single global
        // file (`~/.config/zed/AGENTS.md`). It is root-only with auto discovery,
        // so there is no non-root location to render a conventions block into.
        extension: "md",
        supportsGlobal: true,
        ruleDiscoveryMode: "auto",
      },
    },
  ],
  [
    "dsh",
    {
      class: DshRule,
      meta: {
        // DeepSeek Harness loads the user-global `~/.dsh/AGENTS.md` and the
        // project chain of `AGENTS.md` files from the `.git` root down through
        // the session cwd, so a directory-scoped rule is emitted as a nested
        // `<subprojectPath>/AGENTS.md` while plain topic rules fold into the
        // root file (mirrors pool).
        // https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/context/agent-instructions/README.md
        extension: "md",
        supportsGlobal: true,
        ruleDiscoveryMode: "auto",
        collisionPolicy: "fold",
        // The project chain also loads `AGENTS.local.md` as an additive local
        // overlay at each level (default `localInstructionFileCandidates`), so
        // a localRoot rule gets its own file beside the root `AGENTS.md`
        // instead of being appended to the committed one. Project scope only:
        // neither user-global root has a local overlay.
        localRootMode: "separate-local-file",
        localRootFileName: "AGENTS.local.md",
      },
    },
  ],
  [
    "bb",
    {
      // bb appends `<workspace>/.bb/AGENTS.md` and `<dataDir>/AGENTS.md`
      // (`~/.bb/AGENTS.md` by default) to every provider-backed thread's system
      // prompt. It reads only these two files and has no rules directory, so
      // topic rules fold into the root file.
      // https://github.com/get-bb/bb/blob/main/docs/configuration.md#agent-instructions
      class: BbRule,
      meta: {
        extension: "md",
        supportsGlobal: true,
        ruleDiscoveryMode: "auto",
        collisionPolicy: "fold",
      },
    },
  ],
  [
    "deepcode",
    {
      class: DeepcodeRule,
      meta: {
        // DeepCode reads the project-root AGENTS.md plus per-package AGENTS.md
        // files (the one closer to the working directory wins on conflicts) and
        // a personal `~/.deepcode/AGENTS.md`. There is no modular rules
        // directory, so topic rules fold into the root file, while
        // directory-scoped rules (`agentsmd.subprojectPath`) are emitted as
        // nested `<dir>/AGENTS.md` files (mirrors dsh/warp).
        // https://github.com/HKUDS/DeepCode/blob/main/docs/guide/skills-and-memory.md
        extension: "md",
        supportsGlobal: true,
        ruleDiscoveryMode: "auto",
        collisionPolicy: "fold",
      },
    },
  ],
]);
