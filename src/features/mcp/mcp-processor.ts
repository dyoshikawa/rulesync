import { resolve } from "node:path";

import { RULESYNC_MCP_RELATIVE_FILE_PATH } from "../../constants/rulesync-paths.js";
import { FeatureProcessor } from "../../types/feature-processor.js";
import type { FeatureOptions } from "../../types/features.js";
import { RulesyncFile } from "../../types/rulesync-file.js";
import { ToolFile } from "../../types/tool-file.js";
import { mcpProcessorToolTargetTuple } from "../../types/tool-target-tuples.js";
import { ToolTarget } from "../../types/tool-targets.js";
import { quoteForLog } from "../../utils/control-characters.js";
import { formatError } from "../../utils/error.js";
import { isFileNotFoundError } from "../../utils/file.js";
import { blankBom, parseJsonc } from "../../utils/jsonc.js";
import type { Logger } from "../../utils/logger.js";
import { quoteValueForWarning } from "../../utils/quote-value.js";
import { reportToolLoadError } from "../../utils/tool-load-failure.js";
import { isPlainObject } from "../../utils/type-guards.js";
import * as v from "../../utils/valibot.js";
import { getRunSharedEntries, recordRunSharedEntries } from "../../utils/warned-once.js";
import { AiassistantMcp } from "./aiassistant-mcp.js";
import { AiderdeskMcp } from "./aiderdesk-mcp.js";
import { AmpMcp } from "./amp-mcp.js";
import { AntigravityCliMcp } from "./antigravity-cli-mcp.js";
import { AntigravityIdeMcp } from "./antigravity-ide-mcp.js";
import { AntigravityPluginMcp } from "./antigravity-plugin-mcp.js";
import { AugmentcodeMcp } from "./augmentcode-mcp.js";
import { AugmentcodePluginMcp } from "./augmentcode-plugin-mcp.js";
import { BbMcp } from "./bb-mcp.js";
import { BobMcp } from "./bob-mcp.js";
import { ClaudecodeMcp } from "./claudecode-mcp.js";
import { ClaudecodePluginMcp } from "./claudecode-plugin-mcp.js";
import { ClineMcp } from "./cline-mcp.js";
import { CodebuddyMcp } from "./codebuddy-mcp.js";
import { CodebuffMcp } from "./codebuff-mcp.js";
import { CodewhaleMcp } from "./codewhale-mcp.js";
import { CodexcliMcp } from "./codexcli-mcp.js";
import { CodexcliPluginMcp } from "./codexcli-plugin-mcp.js";
import { CommandcodeMcp } from "./commandcode-mcp.js";
import { CommandcodePluginMcp } from "./commandcode-plugin-mcp.js";
import { ContinueMcp } from "./continue-mcp.js";
import { CopilotMcp } from "./copilot-mcp.js";
import {
  CopilotcliMcp,
  dropOidcImportedFromOtherTools,
  warnCopilotcliOidcNotWritten,
} from "./copilotcli-mcp.js";
import { CopilotcliPluginMcp } from "./copilotcli-plugin-mcp.js";
import { CortexcodeMcp } from "./cortexcode-mcp.js";
import { CrushMcp } from "./crush-mcp.js";
import { CursorMcp } from "./cursor-mcp.js";
import { DeepagentsMcp } from "./deepagents-mcp.js";
import { DeepcodeMcp } from "./deepcode-mcp.js";
import { DevinMcp } from "./devin-mcp.js";
import { DevinPluginMcp } from "./devin-plugin-mcp.js";
import { DshMcp } from "./dsh-mcp.js";
import { FactorydroidMcp } from "./factorydroid-mcp.js";
import { FreehandMcp } from "./freehand-mcp.js";
import { FxMcp } from "./fx-mcp.js";
import { GajaecodeMcp } from "./gajaecode-mcp.js";
import { GitlabduoMcp } from "./gitlabduo-mcp.js";
import { GitlabduoPluginMcp } from "./gitlabduo-plugin-mcp.js";
import { GooseMcp } from "./goose-mcp.js";
import { GrokbuildMcp } from "./grokbuild-mcp.js";
import { HermesagentMcp } from "./hermesagent-mcp.js";
import { JcodeMcp } from "./jcode-mcp.js";
import { JunieMcp } from "./junie-mcp.js";
import { KiloMcp } from "./kilo-mcp.js";
import { KimchiMcp } from "./kimchi-mcp.js";
import { KimiCodeMcp } from "./kimi-code-mcp.js";
import { KimiCodePluginMcp } from "./kimi-code-plugin-mcp.js";
import { KiroCliMcp } from "./kiro-cli-mcp.js";
import { KiroMcp } from "./kiro-mcp.js";
import { MakiMcp } from "./maki-mcp.js";
import { MimocodeMcp } from "./mimocode-mcp.js";
import { MusecodeMcp } from "./musecode-mcp.js";
import { OmpMcp } from "./omp-mcp.js";
import { OpenclawMcp } from "./openclaw-mcp.js";
import { OpencodeMcp } from "./opencode-mcp.js";
import { Opencodev1Mcp } from "./opencodev1-mcp.js";
import { OpenhandsMcp } from "./openhands-mcp.js";
import { PiMcp } from "./pi-mcp.js";
import { PoolMcp } from "./pool-mcp.js";
import { QoderMcp } from "./qoder-mcp.js";
import { QodercnMcp } from "./qodercn-mcp.js";
import { QwencodeMcp } from "./qwencode-mcp.js";
import { ReasonixMcp } from "./reasonix-mcp.js";
import { RooMcp } from "./roo-mcp.js";
import { RovoMcp } from "./rovo-mcp.js";
import { RovodevMcp } from "./rovodev-mcp.js";
import { RulesyncMcp } from "./rulesync-mcp.js";
import { TaktMcp } from "./takt-mcp.js";
import { TheiaMcp } from "./theia-mcp.js";
import {
  ToolMcp,
  ToolMcpForDeletionParams,
  ToolMcpFromFileParams,
  ToolMcpFromRulesyncMcpParams,
  ToolMcpSettablePaths,
} from "./tool-mcp.js";
import { TraeMcp } from "./trae-mcp.js";
import { VibeMcp } from "./vibe-mcp.js";
import { VibePluginMcp } from "./vibe-plugin-mcp.js";
import { WarpMcp } from "./warp-mcp.js";
import { WarpcliMcp } from "./warpcli-mcp.js";
import { WarpfactoryMcp } from "./warpfactory-mcp.js";
import { XumMcp } from "./xum-mcp.js";
import { ZcodeMcp } from "./zcode-mcp.js";
import { ZcodePluginMcp } from "./zcode-plugin-mcp.js";
import { ZedMcp } from "./zed-mcp.js";
import { ZeroMcp } from "./zero-mcp.js";

/**
 * Supported tool targets for McpProcessor.
 * Using a tuple to preserve order for consistent iteration.
 */

export type McpProcessorToolTarget = (typeof mcpProcessorToolTargetTuple)[number];

// Schema for runtime validation
export const McpProcessorToolTargetSchema = v.picklist(mcpProcessorToolTargetTuple);

/**
 * Factory entry for each tool MCP class.
 * Stores the class reference and metadata for a tool.
 */
type ToolMcpFactory = {
  class: {
    fromRulesyncMcp(
      params: ToolMcpFromRulesyncMcpParams & { global?: boolean },
    ): ToolMcp | Promise<ToolMcp>;
    fromFile(params: ToolMcpFromFileParams): Promise<ToolMcp>;
    forDeletion(params: ToolMcpForDeletionParams): ToolMcp;
    getSettablePaths(options?: { global?: boolean }): ToolMcpSettablePaths;
    /**
     * Extra files this tool's MCP config lives in beyond its own settable path
     * — e.g. Kimi Code's `[mcp]` defaults, which belong to the shared user
     * `config.toml` rather than to `mcp.json`. Mirrors the hooks processor's
     * hook of the same name. See {@link KimiCodeMcp.getAuxiliaryFiles}.
     */
    getAuxiliaryFiles?(params: {
      outputRoot?: string;
      global?: boolean;
      rulesyncMcp: RulesyncMcp;
      logger?: Logger;
    }): ToolFile[] | Promise<ToolFile[]>;
  };
  meta: {
    /** Whether the tool supports project-level MCP configuration */
    supportsProject: boolean;
    /** Whether the tool supports global (user-level) MCP configuration */
    supportsGlobal: boolean;
    /**
     * Whether the tool supports enabledTools per MCP server. A per-scope object
     * covers a target whose project and global files differ in format.
     */
    supportsEnabledTools: boolean | { project: boolean; global: boolean };
    /** Whether the tool supports disabledTools per MCP server */
    supportsDisabledTools: boolean;
  };
};

/**
 * Factory Map mapping tool targets to their MCP factories.
 * Using Map to preserve insertion order for consistent iteration.
 */
export const toolMcpFactories = new Map<McpProcessorToolTarget, ToolMcpFactory>([
  [
    "aiassistant",
    {
      // JetBrains AI Assistant reads project-level MCP config from
      // `.ai/mcp/mcp.json` and global (user-level) config from
      // `~/.ai/mcp/mcp.json`. The relative path is identical for both scopes;
      // the base directory changes (cwd for project, home dir for global).
      // Both are the plugin's registry-key defaults; see the note in
      // `src/constants/aiassistant-paths.ts`.
      class: AiassistantMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        supportsEnabledTools: false,
        supportsDisabledTools: false,
      },
    },
  ],
  [
    "aiderdesk",
    {
      // `.aider-desk/mcp-servers.json` (project) and
      // `~/.aider-desk/mcp-servers.json` (global), `{ "mcpServers": { ... } }`.
      // https://github.com/magiksoft/aider-desk/blob/main/docs-site/docs/agent-mode/mcp-servers.md
      class: AiderdeskMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        supportsEnabledTools: false,
        supportsDisabledTools: false,
      },
    },
  ],
  [
    "amp",
    {
      class: AmpMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        supportsEnabledTools: false,
        supportsDisabledTools: false,
      },
    },
  ],
  [
    "antigravity-cli",
    {
      class: AntigravityCliMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        supportsEnabledTools: true,
        supportsDisabledTools: true,
      },
    },
  ],
  [
    "antigravity-ide",
    {
      class: AntigravityIdeMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        supportsEnabledTools: true,
        supportsDisabledTools: true,
      },
    },
  ],
  [
    "antigravity-plugin",
    {
      class: AntigravityPluginMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: false,
        supportsEnabledTools: true,
        supportsDisabledTools: true,
      },
    },
  ],
  [
    "augmentcode",
    {
      // AugmentCode (Auggie CLI) persists MCP servers in the shared settings
      // file `.augment/settings.json` at either scope: the committed workspace
      // file for team-shared servers (project) or `~/.augment/settings.json`
      // (global). https://docs.augmentcode.com/cli/config
      class: AugmentcodeMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        supportsEnabledTools: false,
        supportsDisabledTools: false,
      },
    },
  ],
  [
    "augmentcode-plugin",
    {
      // An Auggie plugin declares its servers in a Claude-style `.mcp.json`
      // (`mcpServers`) at the plugin root, with stdio servers converted as for
      // `.augment/settings.json`. https://docs.augmentcode.com/cli/plugins
      class: AugmentcodePluginMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: false,
        supportsEnabledTools: false,
        supportsDisabledTools: false,
      },
    },
  ],
  [
    "bob",
    {
      // IBM Bob reads `mcpServers` from the dedicated `<project>/.bob/mcp.json`
      // (project) and `~/.bob/settings/mcp.json` (global). Bob has `alwaysAllow` for
      // auto-approval, not a per-server tool filter, so the enabled/disabled
      // tool lists are not emitted.
      // https://bob.ibm.com/docs/ide/configuration/mcp/mcp-in-bob
      class: BobMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        supportsEnabledTools: false,
        supportsDisabledTools: false,
      },
    },
  ],
  [
    "bb",
    {
      // bb (0.51.0+) forwards the servers of the thread folder's `.mcp.json`
      // (Claude Code's format, shared with `claudecode`) to every ACP agent it
      // runs. It has no file-based user-level MCP config, so project only.
      // https://github.com/get-bb/bb/blob/main/docs/configuration.md#custom-acp-agents
      class: BbMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: false,
        supportsEnabledTools: false,
        supportsDisabledTools: false,
      },
    },
  ],
  [
    "claudecode",
    {
      class: ClaudecodeMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        supportsEnabledTools: false,
        supportsDisabledTools: false,
      },
    },
  ],
  [
    "claudecode-plugin",
    {
      class: ClaudecodePluginMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: false,
        supportsEnabledTools: false,
        supportsDisabledTools: false,
      },
    },
  ],
  [
    "claudecode-legacy",
    {
      class: ClaudecodeMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        supportsEnabledTools: false,
        supportsDisabledTools: false,
      },
    },
  ],
  [
    "cline",
    {
      // Cline reads MCP servers only from a single GLOBAL settings file
      // (`~/.cline/data/settings/cline_mcp_settings.json` via
      // `resolveMcpSettingsPath()`); it has no project-scoped MCP location.
      // https://github.com/cline/cline/blob/main/sdk/packages/shared/src/storage/paths.ts
      class: ClineMcp,
      meta: {
        supportsProject: false,
        supportsGlobal: true,
        supportsEnabledTools: false,
        supportsDisabledTools: false,
      },
    },
  ],
  [
    "codebuddy",
    {
      // CodeBuddy Code reads the project `.mcp.json` at the repository root and
      // the user `~/.codebuddy/.mcp.json`; it has no per-server tool
      // allow/deny lists.
      // https://www.codebuddy.ai/docs/cli/mcp
      class: CodebuddyMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        supportsEnabledTools: false,
        supportsDisabledTools: false,
      },
    },
  ],
  [
    "codebuff",
    {
      // Codebuff (Freebuff) reads `.agents/mcp.json` in the project and
      // `~/.agents/mcp.json` in the home directory; its server schema has no
      // per-server tool allow/deny lists.
      // https://www.codebuff.com/docs/tips/mcp-servers
      class: CodebuffMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        supportsEnabledTools: false,
        supportsDisabledTools: false,
      },
    },
  ],
  [
    "codewhale",
    {
      // Codewhale reads `.codewhale/mcp.json` in a trusted workspace and
      // `~/.codewhale/mcp.json` for the user; servers carry
      // `enabled_tools` / `disabled_tools` filters.
      // https://github.com/Hmbown/Codewhale/blob/main/docs/MCP.md
      class: CodewhaleMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        supportsEnabledTools: true,
        supportsDisabledTools: true,
      },
    },
  ],
  [
    "codexcli",
    {
      class: CodexcliMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        supportsEnabledTools: true,
        supportsDisabledTools: true,
      },
    },
  ],
  [
    "codexcli-plugin",
    {
      // A Codex Agent Plugins bundle declares its servers in `mcp.json` at the
      // plugin root, which has no tool filters (those live in the user's
      // `config.toml` under `plugins.<plugin>.mcp_servers.<server>`).
      // https://developers.openai.com/plugins/build/plugins
      class: CodexcliPluginMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: false,
        supportsEnabledTools: false,
        supportsDisabledTools: false,
      },
    },
  ],
  [
    "commandcode",
    {
      // Command Code reads the project `.mcp.json` at the repository root and
      // the user `~/.commandcode/mcp.json`; it has no per-server tool
      // allow/deny lists.
      // https://commandcode.ai/docs/mcp
      class: CommandcodeMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        supportsEnabledTools: false,
        supportsDisabledTools: false,
      },
    },
  ],
  [
    "commandcode-plugin",
    {
      // A Command Code Agent Plugins bundle declares its servers in `mcp.json`
      // at the plugin root, which has no tool filters.
      // https://commandcode.ai/docs/plugins
      class: CommandcodePluginMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: false,
        supportsEnabledTools: false,
        supportsDisabledTools: false,
      },
    },
  ],
  [
    "continue",
    {
      class: ContinueMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        supportsEnabledTools: false,
        supportsDisabledTools: false,
      },
    },
  ],
  [
    "copilot",
    {
      class: CopilotMcp,
      meta: {
        supportsProject: true,
        // `~/.copilot/mcp-config.json`, shared with `copilotcli`.
        supportsGlobal: true,
        // The global portable file reads it as the `tools` allowlist (the same
        // writer as `copilotcli`). The project `.mcp.json` is shared with
        // Claude Code and the other targets writing it, none of which emit a
        // tool filter there, so project mode keeps the shared pass-through.
        supportsEnabledTools: { project: false, global: true },
        supportsDisabledTools: false,
      },
    },
  ],
  [
    "copilotcli",
    {
      class: CopilotcliMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        // Emitted as the documented per-server `tools` allowlist. There is no
        // `disabledTools` counterpart upstream.
        supportsEnabledTools: true,
        supportsDisabledTools: false,
      },
    },
  ],
  [
    "copilotcli-plugin",
    {
      // A Copilot CLI Agent Plugins bundle declares its servers in `mcp.json`
      // at the plugin root, which has no tool filters.
      // https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-plugin-reference
      class: CopilotcliPluginMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: false,
        supportsEnabledTools: false,
        supportsDisabledTools: false,
      },
    },
  ],
  [
    "cortexcode",
    {
      // Rulesync syncs Cortex Code MCP servers in the user-scoped file
      // `~/.snowflake/cortex/mcp.json`.
      // https://docs.snowflake.com/en/user-guide/cortex-code/extensibility#mcp-configuration
      class: CortexcodeMcp,
      meta: {
        supportsProject: false,
        supportsGlobal: true,
        supportsEnabledTools: false,
        supportsDisabledTools: false,
      },
    },
  ],
  [
    "crush",
    {
      // Crush reads the `mcp` key of `<project>/crush.json` (or `.crush.json`)
      // and `~/.config/crush/crush.json`; each server carries its own
      // `enabled_tools` / `disabled_tools` filters.
      // https://github.com/charmbracelet/crush/blob/main/docs/config/README.md
      class: CrushMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        supportsEnabledTools: true,
        supportsDisabledTools: true,
      },
    },
  ],
  [
    "cursor",
    {
      class: CursorMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        supportsEnabledTools: false,
        supportsDisabledTools: false,
      },
    },
  ],
  [
    "deepagents",
    {
      class: DeepagentsMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        // dcode filters a server's tools with `allowedTools` / `disabledTools`
        // (each entry a tool name or an fnmatch glob). `DeepagentsMcp`
        // translates the canonical `enabledTools` onto `allowedTools`, so both
        // have to survive the strip.
        // https://docs.langchain.com/oss/deepagents/code/mcp-tools
        supportsEnabledTools: true,
        supportsDisabledTools: true,
      },
    },
  ],
  [
    "dsh",
    {
      // DeepSeek Harness persists MCP servers as `@deepseek-ai/dsh-mcp-client`
      // `insert` rows of the home-level Cordis patch layer
      // `~/.dsh/cordis.patch.yml`; it has no project-scoped MCP file, and the
      // client has no per-server tool allow/deny lists.
      class: DshMcp,
      meta: {
        supportsProject: false,
        supportsGlobal: true,
        supportsEnabledTools: false,
        supportsDisabledTools: false,
      },
    },
  ],
  [
    "factorydroid",
    {
      class: FactorydroidMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        // Droid documents both per-server filters: `enabledTools` ("When the
        // list is non-empty, only these tools are loaded") and `disabledTools`
        // ("Excluded tools are never loaded into context"); a tool named in both
        // stays excluded. The adapter passes both through unchanged, except
        // that it skips a server with an empty `enabledTools` (see
        // `FactorydroidMcp`).
        // https://docs.factory.com/harness/mcp
        supportsEnabledTools: true,
        supportsDisabledTools: true,
      },
    },
  ],
  [
    "freehand",
    {
      // Freehand reads MCP servers only from `mcp_servers` in the user settings
      // file `~/.freehand/config.json` (or `$FREEHAND_HOME/config.json`): "A
      // repository cannot add servers", so this target is global-only.
      // https://github.com/microsoft/FreeHand/blob/v0.1.6/docs/usage.md#mcp-servers
      class: FreehandMcp,
      meta: {
        supportsProject: false,
        supportsGlobal: true,
        supportsEnabledTools: false,
        supportsDisabledTools: false,
      },
    },
  ],
  [
    "fx",
    {
      // fx reads user MCP servers from `~/.fx/mcp.json`. In a project it reads
      // the shared `.mcp.json`, which other targets (claudecode) already
      // write, so this target is global-only.
      // https://fx.sh/docs/capabilities/mcp.md
      class: FxMcp,
      meta: {
        supportsProject: false,
        supportsGlobal: true,
        supportsEnabledTools: false,
        supportsDisabledTools: false,
      },
    },
  ],
  [
    "goose",
    {
      // Goose reads MCP servers as "extensions" from the global user config
      // `~/.config/goose/config.yaml`, and (since v1.39.0) discovers stdio-only
      // MCP extensions in open plugins at project scope
      // `.agents/plugins/rulesync/.mcp.json` (Claude-style `mcpServers`).
      // https://goose-docs.ai/docs/getting-started/using-extensions/
      // https://github.com/aaif-goose/goose/pull/9471
      class: GooseMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        supportsEnabledTools: false,
        supportsDisabledTools: false,
      },
    },
  ],
  [
    "gitlabduo",
    {
      // GitLab Duo CLI reads `.gitlab/duo/mcp.json` (workspace) and
      // `~/.gitlab/duo/mcp.json` (user) in the `mcpServers` shape. Its only
      // per-server tool field is `approvedTools` (auto-approval), not a filter.
      // https://docs.gitlab.com/user/gitlab_duo/model_context_protocol/mcp_clients/
      class: GitlabduoMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        supportsEnabledTools: false,
        supportsDisabledTools: false,
      },
    },
  ],
  [
    "gitlabduo-plugin",
    {
      // A GitLab Duo CLI plugin declares its servers in an Agent Plugins
      // `mcp.json` at the plugin root, which has no tool filters.
      // https://docs.gitlab.com/user/gitlab_duo_cli/customize/#create-a-plugin
      class: GitlabduoPluginMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: false,
        supportsEnabledTools: false,
        supportsDisabledTools: false,
      },
    },
  ],
  [
    "grokbuild",
    {
      // Grok Build stores MCP servers in `.grok/config.toml` (project) and
      // `~/.grok/config.toml` (global) as `[mcp_servers.<name>]` tables.
      // `disabledTools` maps onto the user-config-only top-level
      // `[disabled_mcp_tools]` table, so `GrokbuildMcp` writes it in global
      // mode and warns and drops it in project mode. There is no per-server
      // tool allowlist, so `enabledTools` stays unsupported.
      // https://docs.x.ai/build/overview
      class: GrokbuildMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        supportsEnabledTools: false,
        supportsDisabledTools: true,
      },
    },
  ],
  [
    "hermesagent",
    {
      // Hermes Agent reads MCP servers from the `mcp_servers` key of the global
      // user config `~/.hermes/config.yaml` (the HERMES_HOME directory); it has
      // no project-scoped MCP location. Per-server tool filtering uses
      // `tools.include` and `tools.exclude`.
      class: HermesagentMcp,
      meta: {
        supportsProject: false,
        supportsGlobal: true,
        supportsEnabledTools: true,
        supportsDisabledTools: true,
      },
    },
  ],
  [
    "openclaw",
    {
      // OpenClaw reads MCP servers from `mcp.servers` of its global JSON5
      // Gateway config `~/.openclaw/openclaw.json`; it has no project-scoped
      // MCP location. Per-server tool filtering uses `toolFilter.include` and
      // `toolFilter.exclude`.
      class: OpenclawMcp,
      meta: {
        supportsProject: false,
        supportsGlobal: true,
        supportsEnabledTools: true,
        supportsDisabledTools: true,
      },
    },
  ],
  [
    "openhands",
    {
      // OpenHands reads MCP servers only from the user-level
      // `~/.openhands/mcp.json` (`mcpServers`, FastMCP format); it has no
      // project-scoped MCP file and no per-server tool allow/deny lists.
      // https://docs.openhands.dev/openhands/usage/cli/mcp-servers
      class: OpenhandsMcp,
      meta: {
        supportsProject: false,
        supportsGlobal: true,
        supportsEnabledTools: false,
        supportsDisabledTools: false,
      },
    },
  ],
  [
    "kimchi",
    {
      // `mcpServers` of `.kimchi/mcp.json` (project) and
      // `~/.config/kimchi/harness/mcp.json` (user). The per-server filters are
      // called `includeTools` and `excludeTools` there.
      // https://docs.kimchi.dev/docs/coding-mcp-servers.md
      class: KimchiMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        supportsEnabledTools: true,
        supportsDisabledTools: true,
      },
    },
  ],
  [
    "kimi-code",
    {
      class: KimiCodeMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        supportsEnabledTools: true,
        supportsDisabledTools: true,
      },
    },
  ],
  [
    "kilo",
    {
      class: KiloMcp,
      meta: {
        supportsProject: true,
        // Kilo CLI reads global MCP from `~/.config/kilo/kilo.json` (or
        // `kilo.jsonc`). The path machinery in `KiloMcp.getSettablePaths`
        // already routes global mode to that location; only this flag
        // was gating it off. Kilo is an OpenCode fork and uses an
        // identical native MCP schema, so global parity with opencode
        // is the natural state.
        supportsGlobal: true,
        // Kilo's `tools` map is the same per-tool allow/deny surface OpenCode
        // has, and this adapter has always imported it. Leaving these off left
        // the write side unable to see the fields it converts, so a filter read
        // out of `kilo.jsonc` was deleted from it on the next generate.
        supportsEnabledTools: true,
        supportsDisabledTools: true,
      },
    },
  ],
  [
    "kiro",
    {
      class: KiroMcp,
      meta: {
        supportsProject: true,
        // Kiro reads global MCP from `~/.kiro/settings/mcp.json` (same relative
        // path as the project file), per the `KIRO_HOME` layout.
        supportsGlobal: true,
        supportsEnabledTools: false,
        supportsDisabledTools: true,
      },
    },
  ],
  [
    // Kiro IDE and CLI share the same `.kiro/settings/mcp.json` MCP config
    // (project) and `~/.kiro/settings/mcp.json` (global).
    "kiro-cli",
    {
      // `KiroCliMcp` only adds the `KIRO_HOME` relocation of the global file.
      class: KiroCliMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        supportsEnabledTools: false,
        supportsDisabledTools: true,
      },
    },
  ],
  [
    "kiro-ide",
    {
      class: KiroMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        supportsEnabledTools: false,
        supportsDisabledTools: true,
      },
    },
  ],
  [
    "junie",
    {
      class: JunieMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        supportsEnabledTools: false,
        supportsDisabledTools: false,
      },
    },
  ],
  [
    "maki",
    {
      // `[mcp.<name>]` tables of `.maki/mcp.toml` (project) and
      // `~/.config/maki/mcp.toml` (user). There is no per-server tool allow or
      // deny list in this file (tool rules live in permissions.toml).
      // https://maki.sh/docs/mcp/
      class: MakiMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        supportsEnabledTools: false,
        supportsDisabledTools: false,
      },
    },
  ],
  [
    "mimocode",
    {
      class: MimocodeMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        supportsEnabledTools: true,
        supportsDisabledTools: true,
      },
    },
  ],
  [
    "musecode",
    {
      // Muse Code reads MCP servers only from the `mcp_servers` block of the
      // GLOBAL user settings file `~/.config/muse/settings.json`
      // (`"schema_version": 1` required); no project-scoped MCP location is
      // documented. Transports are `stdio` (command/args/env) and
      // `streamable_http` (url/headers); there are no per-server tool
      // allow/deny lists. https://dev.meta.ai/docs/muse-code/extending.md
      class: MusecodeMcp,
      meta: {
        supportsProject: false,
        supportsGlobal: true,
        supportsEnabledTools: false,
        supportsDisabledTools: false,
      },
    },
  ],
  [
    "gajaecode",
    {
      // `.gjc/mcp.json` (project) and `~/.gjc/agent/mcp.json` (global).
      // https://github.com/Yeachan-Heo/gajae-code/blob/main/docs/standalone-mcp.md
      class: GajaecodeMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        supportsEnabledTools: false,
        supportsDisabledTools: false,
      },
    },
  ],
  [
    "omp",
    {
      class: OmpMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        supportsEnabledTools: false,
        supportsDisabledTools: false,
      },
    },
  ],
  [
    "opencode",
    {
      class: OpencodeMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        supportsEnabledTools: true,
        supportsDisabledTools: true,
      },
    },
  ],
  [
    "opencodev1",
    {
      class: Opencodev1Mcp,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        supportsEnabledTools: true,
        supportsDisabledTools: true,
      },
    },
  ],
  [
    "pi",
    {
      // Pi 1.0+ reads `mcpServers` from `.pi/mcp.json` (project, once trusted)
      // and `~/.pi/agent/mcp.json` (global); there are no per-server tool
      // allow/deny lists (`toolExposure` is a different model).
      // https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/mcp.md
      class: PiMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        supportsEnabledTools: false,
        supportsDisabledTools: false,
      },
    },
  ],
  [
    "pool",
    {
      class: PoolMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        supportsEnabledTools: true,
        supportsDisabledTools: true,
      },
    },
  ],
  [
    "qoder",
    {
      // Qoder reads the project `.mcp.json` (shared with Claude Code) and the
      // `mcpServers` key of the user `~/.qoder/settings.json`. Per-server tool
      // filters are not documented for these files.
      // https://docs.qoder.com/en/cli/04-extending-qoder-cli/mcp-servers
      class: QoderMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        supportsEnabledTools: false,
        supportsDisabledTools: false,
      },
    },
  ],
  [
    "qodercn",
    {
      // Qoder CN reads the same project `.mcp.json`; user servers live under
      // the `mcpServers` key of `~/.qoder-cn/settings.json`.
      // https://docs.qoder.cn/cli/mcp-reference
      class: QodercnMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        supportsEnabledTools: false,
        supportsDisabledTools: false,
      },
    },
  ],
  [
    "qwencode",
    {
      // Qwen Code reads MCP servers from the `mcpServers` key of
      // `.qwen/settings.json` (project) / `~/.qwen/settings.json` (global).
      // Project import also reads the Claude-parity root `.mcp.json` beneath
      // settings (settings win); generation never writes it.
      // It supports per-server tool filtering via `includeTools` (allowlist)
      // and `excludeTools` (denylist), which the adapter maps to/from
      // rulesync's `enabledTools`/`disabledTools`.
      class: QwencodeMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        supportsEnabledTools: true,
        supportsDisabledTools: true,
      },
    },
  ],
  [
    "reasonix",
    {
      // Reasonix reads MCP servers as `[[plugins]]` array-of-tables entries from
      // `./reasonix.toml` (project) / `~/.reasonix/config.toml` (global). Each
      // entry carries a `name` plus the standard transport fields. The CLI v2
      // line adds a per-server `disabled_tools` denylist of raw tool names, but
      // no allowlist.
      // https://github.com/esengine/DeepSeek-Reasonix/blob/v2.31.0/internal/contract/config/plugin_entry.go
      class: ReasonixMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        supportsEnabledTools: false,
        supportsDisabledTools: true,
      },
    },
  ],
  [
    "roo",
    {
      class: RooMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: false,
        // The per-server MCP schema carries `disabledTools` (a denylist that
        // clears each named tool's `enabledForPrompt`) but no `enabledTools`,
        // so the filter is denylist-only. Leaving the flag false stripped the
        // value before `RooMcp` saw it, deleting a filter already written in
        // `.roo/mcp.json` on the next generate.
        // https://github.com/Zoo-Code-Org/Zoo-Code/blob/main/src/services/mcp/McpHub.ts
        supportsEnabledTools: false,
        supportsDisabledTools: true,
      },
    },
  ],
  [
    "zoocode",
    {
      // Zoo Code keeps Roo's `.roo/mcp.json`; the class is shared, and so is
      // the denylist-only tool filter described on the `roo` entry above.
      class: RooMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: false,
        supportsEnabledTools: false,
        supportsDisabledTools: true,
      },
    },
  ],
  [
    "rovo",
    {
      // Rovo CLI reads user servers from `~/.rovo/mcp.json` (the file
      // `rovo mcp` opens), with `disabledMcpServers` and `mcpConfigPath` in
      // `~/.rovo/config.yml`. Global-only: no project folder is documented.
      // https://community.atlassian.com/forums/discussion/3315222/introducing-rovo-cli-beta
      class: RovoMcp,
      meta: {
        supportsProject: false,
        supportsGlobal: true,
        supportsEnabledTools: false,
        supportsDisabledTools: false,
      },
    },
  ],
  [
    "rovodev",
    {
      class: RovodevMcp,
      meta: {
        // Project `.rovodev/mcp.json` is the repo-committed surface the
        // Bitbucket Cloud Agentic Pipelines guide documents alongside the
        // global `~/.rovodev/mcp.json`.
        supportsProject: true,
        supportsGlobal: true,
        supportsEnabledTools: false,
        supportsDisabledTools: false,
      },
    },
  ],
  [
    "takt",
    {
      // Takt has no project/global registry of MCP server *definitions* — those
      // live per-step in workflow YAML. `.takt/config.yaml` (project) /
      // `~/.takt/config.yaml` (global) only hold the default-deny transport
      // allowlist `workflow_mcp_servers: { stdio, sse, http }`. TaktMcp emits
      // that allowlist (derived from the rulesync servers' transports); the
      // concrete server map is intentionally not representable here.
      // https://github.com/nrslib/takt/blob/main/docs/configuration.md
      class: TaktMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        supportsEnabledTools: false,
        supportsDisabledTools: false,
      },
    },
  ],
  [
    "theia",
    {
      // Theia AI reads MCP servers from the `ai-features.mcp.mcpServers`
      // preference; workspace preferences live in `.theia/settings.json`. The
      // user settings path differs per Theia-based product and is not
      // documented, and the server entry has no tool allow/deny list.
      // https://theia-ide.org/docs/user_ai/#mcp-integration
      class: TheiaMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: false,
        supportsEnabledTools: false,
        supportsDisabledTools: false,
      },
    },
  ],
  [
    "trae",
    {
      // Trae reads project MCP servers from `.trae/mcp.json` (`mcpServers`);
      // user-level servers are managed in the IDE UI with no documented file,
      // and the per-server schema has no tool allow/deny list.
      // https://docs.trae.ai/ide/add-mcp-servers?_lang=en
      class: TraeMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: false,
        supportsEnabledTools: false,
        supportsDisabledTools: false,
      },
    },
  ],
  [
    "vibe",
    {
      class: VibeMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        // Vibe has no per-server `enabled_tools`, but `_MCPBase.disabled_tools`
        // is exactly the canonical field ("tool names, without the server
        // prefix, to disable"). Leaving it false stripped the value before the
        // adapter saw it, so import wrote `disabledTools` that generate then
        // dropped — re-enabling the tools the user had disabled.
        supportsEnabledTools: false,
        supportsDisabledTools: true,
      },
    },
  ],
  [
    "vibe-plugin",
    {
      // A Vibe plugin declares its servers in an Agent Plugins `mcp.json` at
      // the plugin root, which has no tool filters.
      // https://github.com/mistralai/mistral-vibe/blob/v2.25.8/vibe/core/plugins/_native.py
      class: VibePluginMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: false,
        supportsEnabledTools: false,
        supportsDisabledTools: false,
      },
    },
  ],
  [
    "warp",
    {
      class: WarpMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        supportsEnabledTools: false,
        supportsDisabledTools: false,
      },
    },
  ],
  [
    "warpcli",
    {
      // The standalone Warp Agent CLI reads MCP servers only from its own
      // global `.mcp.json` ("Project-scoped MCP config files in repositories
      // are not detected"); the path differs per platform, resolved in
      // WarpcliMcp.getSettablePaths.
      // https://docs.warp.dev/agents/cli/configuration/
      class: WarpcliMcp,
      meta: {
        supportsProject: false,
        supportsGlobal: true,
        supportsEnabledTools: false,
        supportsDisabledTools: false,
      },
    },
  ],
  [
    "warpfactory",
    {
      // Warp Factories grants MCP servers to every worker through the
      // `mcpServers` map of the factory definition's `factory/factory.yaml`
      // (`command` / `args` / `env`, `url` / `headers`, or a Warp-managed
      // `warpId`). The file is the team's factory settings: only
      // `mcpServers` is rulesync's, the file is never created or deleted, and
      // there is no global scope.
      // https://docs.warp.dev/factories/mcp/
      class: WarpfactoryMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: false,
        supportsEnabledTools: false,
        supportsDisabledTools: false,
      },
    },
  ],
  [
    "xum",
    {
      // Xum reads `~/.xum/mcp.jsonc` (user) and the repo override
      // `.xum/mcp.jsonc` (project): a `servers` map of stdio command strings
      // or `{ transport, url, headers }` remote entries. `toolAllowlist` maps
      // the canonical `enabledTools`; there is no per-server deny list.
      // https://xum.cdr.dev/config/mcp-servers
      class: XumMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        supportsEnabledTools: true,
        supportsDisabledTools: false,
      },
    },
  ],
  [
    "jcode",
    {
      // jcode reads `~/.jcode/mcp.json` (user) and, per project,
      // `.jcode/mcp.json` before `.mcp.json`: a Claude Code style
      // `mcpServers` map (stdio, Streamable HTTP and SSE servers). There is no
      // per-server tool allow or deny list.
      // https://github.com/1jehuang/jcode/blob/master/docs/MCP_REMOTE.md
      class: JcodeMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        supportsEnabledTools: false,
        supportsDisabledTools: false,
      },
    },
  ],
  [
    "devin",
    {
      class: DevinMcp,
      meta: {
        // Devin Local reads MCP servers from the `mcpServers` key of its
        // dedicated config file (since v3000.3): `.devin/mcp_config.json`
        // (project) and `~/.config/devin/mcp_config.json` (global). Each server
        // may carry a `disabledTools` array, but Devin has no `enabledTools`
        // concept.
        supportsProject: true,
        supportsGlobal: true,
        supportsEnabledTools: false,
        supportsDisabledTools: true,
      },
    },
  ],
  [
    "devin-plugin",
    {
      // A Devin plugin declares its servers in a root `.mcp.json`, read with
      // the same server shape (including `disabledTools`) as
      // `.devin/mcp_config.json`.
      // https://docs.devin.ai/cli/extensibility/plugins/overview
      class: DevinPluginMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: false,
        supportsEnabledTools: false,
        supportsDisabledTools: true,
      },
    },
  ],
  [
    "kimi-code-plugin",
    {
      // A Kimi Code plugin declares its servers inline under `mcpServers` in
      // its manifest (`kimi.plugin.json`), with the same server schema as
      // `.kimi-code/mcp.json`.
      // https://moonshotai.github.io/kimi-code/en/customization/plugins.html#mcp-servers-in-plugins
      class: KimiCodePluginMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: false,
        supportsEnabledTools: true,
        supportsDisabledTools: true,
      },
    },
  ],
  [
    "zcode",
    {
      class: ZcodeMcp,
      meta: {
        // ZCode reads `mcp.servers` from `<project>/.zcode/config.json` and
        // `~/.zcode/cli/config.json`. Per-server tool filters are not part of
        // the documented entry shape.
        // https://zcode.z.ai/en/docs/mcp-services
        supportsProject: true,
        supportsGlobal: true,
        supportsEnabledTools: false,
        supportsDisabledTools: false,
      },
    },
  ],
  [
    "zero",
    {
      class: ZeroMcp,
      meta: {
        // Zero reads `mcp.servers` from `.zero/config.json` and
        // `<user config dir>/zero/config.json` (stdio, http and sse).
        // https://github.com/Twigpine/zero/blob/main/docs/EXTENDING.md
        supportsProject: true,
        supportsGlobal: true,
        supportsEnabledTools: false,
        supportsDisabledTools: false,
      },
    },
  ],
  [
    "zcode-plugin",
    {
      // A ZCode plugin declares its servers in `.mcp.json` (`mcpServers`) at
      // the plugin root. https://zcode.z.ai/en/docs/plugin
      class: ZcodePluginMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: false,
        supportsEnabledTools: false,
        supportsDisabledTools: false,
      },
    },
  ],
  [
    "zed",
    {
      class: ZedMcp,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
        supportsEnabledTools: false,
        supportsDisabledTools: false,
      },
    },
  ],
  [
    "deepcode",
    {
      class: DeepcodeMcp,
      meta: {
        // DeepCode reads top-level `mcpServers` from the project
        // `deepcode_config.json` and `~/.deepcode/deepcode_config.json`, with
        // per-server `enabledTools` / `disabledTools` filters.
        // https://github.com/HKUDS/DeepCode/blob/main/docs/integrations/MCP.md
        supportsProject: true,
        supportsGlobal: true,
        supportsEnabledTools: true,
        supportsDisabledTools: true,
      },
    },
  ],
]);

// Derive tool target arrays from factory metadata
const mcpProcessorToolTargets: ToolTarget[] = [...toolMcpFactories]
  .filter(([, factory]) => factory.meta.supportsProject)
  .map(([target]) => target);

const mcpProcessorToolTargetsGlobal: ToolTarget[] = [...toolMcpFactories]
  .filter(([, factory]) => factory.meta.supportsGlobal)
  .map(([target]) => target);

/**
 * Factory retrieval function type for dependency injection.
 * Allows injecting custom factory implementations for testing purposes.
 */
type GetFactory = (target: McpProcessorToolTarget) => ToolMcpFactory;

const defaultGetFactory: GetFactory = (target) => {
  const factory = toolMcpFactories.get(target);
  if (!factory) {
    throw new Error(`Unsupported tool target: ${target}`);
  }
  return factory;
};

/**
 * Warn about per-server tool filters the target tool cannot express.
 *
 * `enabledTools`/`disabledTools` are canonical fields, so a single
 * `.rulesync/.mcp.json` can carry a filter that only some targets read. The
 * unsupported ones are stripped before generation (writing them would produce a
 * key the tool discards on load), which used to happen silently — the filter
 * simply did not apply and nothing said so. Warning names the servers whose
 * filter is being dropped for this target so the gap is visible at generate
 * time rather than in the tool's behavior.
 *
 * Only fields actually present are reported, so a config that never authored
 * the filter stays quiet.
 */
function warnStrippedMcpServerFields({
  mcpServers,
  fields,
  toolTarget,
  logger,
}: {
  // The parsed `mcpServers` block. Typed optional because this reads the raw
  // parsed JSON: a file that omits the block entirely (or was constructed with
  // `validate: false`) has no map to inspect, and that is not a reason to fail
  // a generate.
  mcpServers: Record<string, Record<string, unknown>> | undefined;
  fields: string[];
  toolTarget: ToolTarget;
  logger: Logger;
}): void {
  for (const field of fields) {
    const serverNames = Object.entries(mcpServers ?? {})
      .filter(([, serverConfig]) => serverConfig[field] !== undefined)
      .map(([serverName]) => serverName);
    if (serverNames.length === 0) {
      continue;
    }
    logger.warn(
      `${toolTarget} does not read the per-server \`${field}\` MCP tool filter; dropping it from ${serverNames.join(", ")}.`,
    );
  }
}

const DEVIN_PLUGIN_TARGET = "devin-plugin";

/**
 * Warn when `devin-plugin` and another plugin target write different content
 * to one `.mcp.json` in the same run, so only the later target's servers stay.
 *
 * Devin reads flat OAuth fields and `transport`, Claude Code style loaders the
 * nested `oauth` object and `type`, so no single file serves both once a server
 * uses OAuth or SSE. Each target needs an output root of its own then.
 */
function warnIfDevinPluginBundleConflicts({
  toolTarget,
  file,
  logger,
}: {
  toolTarget: string;
  file: ToolFile;
  logger: Logger;
}): void {
  if (!toolTarget.endsWith("-plugin")) return;
  const key = `plugin-mcp:${resolve(file.getFilePath())}`;
  const content = file.getFileContent();
  // Pairs of target and content, one per plugin target that wrote the path.
  const written = getRunSharedEntries(key) ?? [];
  for (let index = 0; index < written.length; index += 2) {
    const other = written[index];
    const involvesDevin = toolTarget === DEVIN_PLUGIN_TARGET || other === DEVIN_PLUGIN_TARGET;
    if (!involvesDevin || other === toolTarget || written[index + 1] === content) continue;
    logger.warn(
      `The ${other} and ${toolTarget} targets both write ${quoteForLog(file.getRelativePathFromCwd())} with ` +
        `different MCP servers, so only the servers of ${toolTarget} stay in it. ` +
        `Give each target its own output root.`,
    );
  }
  recordRunSharedEntries(key, [...written, toolTarget, content]);
}

/** The keys one of which every server a reader understood has. */
const CONNECTION_KEYS = ["command", "url", "httpUrl", "serverUrl"] as const;

/**
 * Refuse a server that is not an object in the tool's file and that its reader
 * did not understand: a reader that spreads each server turns `"cmd"` into
 * `{"0":"c","1":"m","2":"d"}`, which later checks accept. Left alone are a
 * reader that leaves such a server out, and one whose format has servers that
 * are not objects (Xum writes a stdio server as its command line), since the
 * result then says how to connect.
 */
function assertImportedServersAreObjects({
  toolMcp,
  rulesyncMcp,
}: {
  toolMcp: ToolMcp;
  rulesyncMcp: RulesyncMcp;
}): void {
  let raw: unknown;
  try {
    raw = parseJsonc(blankBom(toolMcp.getFileContent()));
  } catch {
    // Not JSON, such as a TOML or YAML config.
    return;
  }
  if (!isPlainObject(raw)) return;
  // `servers` is the key of the VS Code layout (`.vscode/mcp.json`).
  const rawServers = [raw.mcpServers, raw.servers].flatMap((servers) =>
    isPlainObject(servers) ? Object.entries(servers) : [],
  );
  const converted: unknown = rulesyncMcp.getJson().mcpServers;
  if (!isPlainObject(converted)) return;
  for (const [serverName, server] of rawServers) {
    if (isPlainObject(server) || !Object.hasOwn(converted, serverName)) continue;
    const result = converted[serverName];
    if (!isPlainObject(result) || !CONNECTION_KEYS.some((key) => Object.hasOwn(result, key))) {
      throw new Error(`Expected MCP server ${quoteValueForWarning(serverName)} to be an object`);
    }
  }
}

export class McpProcessor extends FeatureProcessor {
  private readonly toolTarget: McpProcessorToolTarget;
  private readonly global: boolean;

  protected override isGlobalScope(): boolean {
    return this.global;
  }

  protected override sweepsThroughInRootLinks(): boolean {
    return this.global;
  }
  private readonly getFactory: GetFactory;
  private readonly featureOptions?: FeatureOptions;
  private readonly preserveUnownedMcpServers: boolean;

  constructor({
    outputRoot = process.cwd(),
    inputRoots,
    toolTarget,
    global = false,
    getFactory = defaultGetFactory,
    dryRun = false,
    logger,
    featureOptions,
    preserveUnownedMcpServers = false,
  }: {
    outputRoot?: string;
    inputRoots?: readonly [string, ...string[]] | readonly string[];
    toolTarget: ToolTarget;
    global?: boolean;
    getFactory?: GetFactory;
    dryRun?: boolean;
    logger: Logger;
    featureOptions?: FeatureOptions;
    preserveUnownedMcpServers?: boolean;
  }) {
    super({ outputRoot, inputRoots, dryRun, logger });
    const result = v.safeParse(McpProcessorToolTargetSchema, toolTarget);
    if (!result.success) {
      throw new Error(
        `Invalid tool target for McpProcessor: ${toolTarget}. ${formatError(result.error)}`,
      );
    }
    this.toolTarget = result.data;
    this.global = global;
    this.getFactory = getFactory;
    this.featureOptions = featureOptions;
    this.preserveUnownedMcpServers = preserveUnownedMcpServers;
  }

  /**
   * Implementation of abstract method from FeatureProcessor
   * Load and parse rulesync MCP files from .rulesync/ directory
   */
  async loadRulesyncFiles(): Promise<RulesyncFile[]> {
    try {
      return [await RulesyncMcp.fromRoots({ inputRoots: this.inputRoots, logger: this.logger })];
    } catch (error) {
      this.reportRulesyncSourceLoadError({
        message: `Failed to load a Rulesync MCP file (${RULESYNC_MCP_RELATIVE_FILE_PATH})`,
        error,
      });
      return [];
    }
  }

  /**
   * Implementation of abstract method from FeatureProcessor
   * Load tool-specific MCP configurations and parse them into ToolMcp instances
   */
  async loadToolFiles({
    forDeletion = false,
  }: {
    forDeletion?: boolean;
  } = {}): Promise<ToolFile[]> {
    try {
      const factory = this.getFactory(this.toolTarget);
      const paths = factory.class.getSettablePaths({ global: this.global });

      if (forDeletion) {
        const toolMcp = factory.class.forDeletion({
          outputRoot: this.outputRoot,
          relativeDirPath: paths.relativeDirPath,
          relativeFilePath: paths.relativeFilePath,
          global: this.global,
        });

        const toolMcps = toolMcp.isDeletable() ? [toolMcp] : [];
        this.logger.debug(`Successfully loaded ${toolMcps.length} ${this.toolTarget} MCP files`);
        return toolMcps;
      }

      const toolMcps = [
        await factory.class.fromFile({
          outputRoot: this.outputRoot,
          validate: true,
          global: this.global,
          logger: this.logger,
        }),
      ];
      this.logger.debug(`Successfully loaded ${toolMcps.length} ${this.toolTarget} MCP files`);
      return toolMcps;
    } catch (error) {
      const message = `Failed to load MCP files for tool target: ${this.toolTarget}`;
      const reason = formatError(error);
      // The tool's own config simply not being there yet is the normal first
      // run, so it stays at debug. Matching on `code` rather than on the
      // message keeps a wrapped or localized error from being read as absence.
      if (isFileNotFoundError(error)) {
        this.logger.debug(`${message}: ${reason}`);
      } else {
        reportToolLoadError({ logger: this.logger, message, reason });
      }
      return [];
    }
  }

  /**
   * Implementation of abstract method from FeatureProcessor
   * Convert RulesyncFile[] to ToolFile[]
   */
  async convertRulesyncFilesToToolFiles(rulesyncFiles: RulesyncFile[]): Promise<ToolFile[]> {
    const rulesyncMcp = rulesyncFiles.find(
      (file): file is RulesyncMcp => file instanceof RulesyncMcp,
    );

    if (!rulesyncMcp) {
      throw new Error(`No ${RULESYNC_MCP_RELATIVE_FILE_PATH} found.`);
    }

    const factory = this.getFactory(this.toolTarget);
    // Resolve the tool-scoped `{toolname}.mcpServers` block and the
    // deprecated per-server `targets` filter for this target.
    const targetedRulesyncMcp = rulesyncMcp.forTarget({
      toolTarget: this.toolTarget,
      global: this.global,
      logger: this.logger,
    });
    // Strip MCP server fields unsupported by the target tool
    const fieldsToStrip: string[] = [];
    const { supportsEnabledTools } = factory.meta;
    const enabledToolsSupported =
      typeof supportsEnabledTools === "boolean"
        ? supportsEnabledTools
        : this.global
          ? supportsEnabledTools.global
          : supportsEnabledTools.project;
    if (!enabledToolsSupported) fieldsToStrip.push("enabledTools");
    if (!factory.meta.supportsDisabledTools) fieldsToStrip.push("disabledTools");
    warnStrippedMcpServerFields({
      mcpServers: targetedRulesyncMcp.getJson().mcpServers,
      fields: fieldsToStrip,
      toolTarget: this.toolTarget,
      logger: this.logger,
    });
    const filteredRulesyncMcp = targetedRulesyncMcp.stripMcpServerFields(fieldsToStrip);
    warnCopilotcliOidcNotWritten({
      rulesyncMcp: targetedRulesyncMcp,
      toolTarget: this.toolTarget,
      global: this.global,
      logger: this.logger,
    });

    const toolMcp = await factory.class.fromRulesyncMcp({
      outputRoot: this.outputRoot,
      rulesyncMcp: filteredRulesyncMcp,
      global: this.global,
      logger: this.logger,
      featureOptions: this.featureOptions,
      preserveUnowned: this.preserveUnownedMcpServers,
    });

    warnIfDevinPluginBundleConflicts({
      toolTarget: this.toolTarget,
      file: toolMcp,
      logger: this.logger,
    });

    // The unfiltered source: an auxiliary file reads the target's own override
    // block, not the per-target server list `forTarget` resolves above.
    // Optional on the factory type, matching the hooks processor: every real
    // tool class inherits the no-op from `ToolMcp`, but the tests drive this
    // with minimal stand-ins that implement only what they exercise.
    const auxiliaryFiles = await factory.class.getAuxiliaryFiles?.({
      outputRoot: this.outputRoot,
      global: this.global,
      rulesyncMcp,
      logger: this.logger,
    });

    return [toolMcp, ...(auxiliaryFiles ?? [])];
  }

  /**
   * Implementation of abstract method from FeatureProcessor
   * Convert ToolFile[] to RulesyncFile[]
   */
  async convertToolFilesToRulesyncFiles(toolFiles: ToolFile[]): Promise<RulesyncFile[]> {
    const toolMcps = toolFiles.filter((file): file is ToolMcp => file instanceof ToolMcp);

    // `oidc` turns on Copilot CLI's OIDC token injection, so only Copilot
    // CLI's own config may bring it into the canonical source.
    const rulesyncMcps = toolMcps.map((toolMcp) => {
      const rulesyncMcp = toolMcp.toRulesyncMcp();
      assertImportedServersAreObjects({ toolMcp, rulesyncMcp });
      return dropOidcImportedFromOtherTools({
        rulesyncMcp,
        toolTarget: this.toolTarget,
        global: this.global,
        logger: this.logger,
      });
    });

    return rulesyncMcps;
  }

  /**
   * Implementation of abstract method from FeatureProcessor
   * Return the tool targets that this processor supports
   */
  static getToolTargets({ global = false }: { global?: boolean } = {}): ToolTarget[] {
    if (global) {
      return mcpProcessorToolTargetsGlobal;
    }
    return mcpProcessorToolTargets;
  }
}
