import { basename, dirname } from "node:path";

import { RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH } from "../../constants/rulesync-paths.js";
import { pickLastRootWithFile } from "../../types/feature-processor.js";
import { FeatureProcessor } from "../../types/feature-processor.js";
import type { PermissionsConfig } from "../../types/permissions.js";
import type { RulesyncFile } from "../../types/rulesync-file.js";
import type { ToolFile } from "../../types/tool-file.js";
import { permissionsProcessorToolTargetTuple } from "../../types/tool-target-tuples.js";
import type { ToolTarget } from "../../types/tool-targets.js";
import { formatError } from "../../utils/error.js";
import { createTempDirectory, isFileNotFoundError, removeTempDirectory } from "../../utils/file.js";
import { ConsoleLogger, type Logger, withFallbackLoggerTarget } from "../../utils/logger.js";
import { getRulesyncSourceCandidates } from "../../utils/rulesync-source-path.js";
import { reportToolLoadError } from "../../utils/tool-load-failure.js";
import { isRecord } from "../../utils/type-guards.js";
import * as v from "../../utils/valibot.js";
import { AmpPermissions } from "./amp-permissions.js";
import { AntigravityCliPermissions } from "./antigravity-cli-permissions.js";
import { AntigravityIdePermissions } from "./antigravity-ide-permissions.js";
import { AugmentcodePermissions } from "./augmentcode-permissions.js";
import { BobPermissions } from "./bob-permissions.js";
import { ClaudecodePermissions } from "./claudecode-permissions.js";
import { ClinePermissions } from "./cline-permissions.js";
import { CodebuddyPermissions } from "./codebuddy-permissions.js";
import { CodewhalePermissions } from "./codewhale-permissions.js";
import { CodexcliPermissions } from "./codexcli-permissions.js";
import { CommandcodePermissions } from "./commandcode-permissions.js";
import { ContinuePermissions } from "./continue-permissions.js";
import { CopilotPermissions } from "./copilot-permissions.js";
import { CopilotcliPermissions } from "./copilotcli-permissions.js";
import { CrushPermissions } from "./crush-permissions.js";
import { CursorPermissions } from "./cursor-permissions.js";
import { DeepagentsPermissions } from "./deepagents-permissions.js";
import { DeepcodePermissions } from "./deepcode-permissions.js";
import { DevinPermissions } from "./devin-permissions.js";
import { FactorydroidPermissions } from "./factorydroid-permissions.js";
import { FxPermissions } from "./fx-permissions.js";
import { GitlabduoPermissions } from "./gitlabduo-permissions.js";
import { GoosePermissions } from "./goose-permissions.js";
import { GrokbuildPermissions } from "./grokbuild-permissions.js";
import { HermesagentPermissions } from "./hermesagent-permissions.js";
import { JuniePermissions } from "./junie-permissions.js";
import { KiloPermissions } from "./kilo-permissions.js";
import { KimchiPermissions } from "./kimchi-permissions.js";
import { KimiCodePermissions } from "./kimi-code-permissions.js";
import { KiroCliScopedPermissions, KiroScopedPermissions } from "./kiro-capability-permissions.js";
import { KiroPermissions } from "./kiro-permissions.js";
import { LettacodePermissions } from "./lettacode-permissions.js";
import { MakiPermissions } from "./maki-permissions.js";
import { MimocodePermissions } from "./mimocode-permissions.js";
import { OmpPermissions } from "./omp-permissions.js";
import { OpencodePermissions } from "./opencode-permissions.js";
import { Opencodev1Permissions } from "./opencodev1-permissions.js";
import { PiPermissions } from "./pi-permissions.js";
import { PoolPermissions } from "./pool-permissions.js";
import { QoderPermissions } from "./qoder-permissions.js";
import { QodercnPermissions } from "./qodercn-permissions.js";
import { QwencodePermissions } from "./qwencode-permissions.js";
import { ReasonixPermissions } from "./reasonix-permissions.js";
import { RooPermissions } from "./roo-permissions.js";
import { RovoPermissions } from "./rovo-permissions.js";
import { RovodevPermissions } from "./rovodev-permissions.js";
import { type PermissionCategoryScope, RulesyncPermissions } from "./rulesync-permissions.js";
import { TabninePermissions } from "./tabnine-permissions.js";
import { TaktPermissions } from "./takt-permissions.js";
import type {
  ToolPermissionsAuxiliaryFilesParams,
  ToolPermissionsFromFileParams,
  ToolPermissionsFromRulesyncPermissionsParams,
  ToolPermissionsSettablePaths,
} from "./tool-permissions.js";
import { ToolPermissions } from "./tool-permissions.js";
import { TraePermissions } from "./trae-permissions.js";
import { VibePermissions } from "./vibe-permissions.js";
import { WarpPermissions } from "./warp-permissions.js";
import { WarpcliPermissions } from "./warpcli-permissions.js";
import { ZcodePermissions } from "./zcode-permissions.js";
import { ZedPermissions } from "./zed-permissions.js";
import { ZoocodePermissions } from "./zoocode-permissions.js";

type PermissionsProcessorToolTarget = (typeof permissionsProcessorToolTargetTuple)[number];

export const PermissionsProcessorToolTargetSchema = v.picklist(permissionsProcessorToolTargetTuple);

type ToolPermissionsFactory = {
  class: {
    fromRulesyncPermissions(
      params: ToolPermissionsFromRulesyncPermissionsParams,
    ): ToolPermissions | Promise<ToolPermissions>;
    fromFile(params: ToolPermissionsFromFileParams): Promise<ToolPermissions>;
    getSettablePaths(options?: { global?: boolean }): ToolPermissionsSettablePaths;
    /**
     * Companion files written after the main permissions file, e.g. Codex
     * CLI's bash rules file.
     */
    getAuxiliaryFiles?(
      params: ToolPermissionsAuxiliaryFilesParams,
    ): ToolFile[] | Promise<ToolFile[]>;
    /**
     * The companion files rulesync alone owns that exist on disk, which
     * `--delete` removes when the run does not generate them.
     */
    getDeletableAuxiliaryFiles?(params: {
      outputRoot: string;
      global: boolean;
    }): Promise<ToolFile[]>;
    /**
     * What this tool alone cannot generate from the source, e.g. a Copilot CLI
     * sandbox key Rulesync does not know. The target then writes nothing and
     * the run fails, while every other target is still generated.
     */
    describeSourceError?(params: { config: PermissionsConfig }): string | undefined;
    /** See `ToolPermissions.importedCategoryScope`. */
    importedCategoryScope(category: string): PermissionCategoryScope;
  };
  meta: {
    supportsProject: boolean;
    supportsGlobal: boolean;
  };
};

export const toolPermissionsFactories = new Map<
  PermissionsProcessorToolTarget,
  ToolPermissionsFactory
>([
  [
    "amp",
    {
      class: AmpPermissions,
      meta: {
        // Amp maps whole-tool `deny` rules onto `amp.tools.disable` in the
        // shared settings file (`.amp/settings.json` / `~/.config/amp/settings.json`)
        // and every rule onto the generated `rulesync-permissions.ts` plugin
        // (`.amp/plugins/` / `~/.config/amp/plugins/`).
        supportsProject: true,
        supportsGlobal: true,
      },
    },
  ],
  [
    "antigravity-cli",
    {
      class: AntigravityCliPermissions,
      meta: {
        // The Antigravity CLI only reads permissions from the global
        // `~/.gemini/antigravity-cli/settings.json`; there is no documented
        // workspace-scoped permissions file.
        supportsProject: false,
        supportsGlobal: true,
      },
    },
  ],
  [
    "antigravity-ide",
    {
      class: AntigravityIdePermissions,
      meta: {
        // The Antigravity IDE reads agent permissions from the committable
        // workspace `.antigravity/settings.json`. The User-scope settings file
        // is a platform-dependent path outside rulesync's home-relative global
        // model, so only project scope is generated.
        supportsProject: true,
        supportsGlobal: false,
      },
    },
  ],
  [
    "augmentcode",
    {
      class: AugmentcodePermissions,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
      },
    },
  ],
  [
    "bob",
    {
      class: BobPermissions,
      meta: {
        // IBM Bob documents its `approval` block only in the user settings file
        // `~/.bob/settings/settings.json` (shared by Bob IDE and Bob Shell);
        // whether a workspace `.bob/settings.json` honors it is undocumented.
        // https://bob.ibm.com/docs/shell/configuration/approval-settings
        supportsProject: false,
        supportsGlobal: true,
      },
    },
  ],
  [
    "claudecode",
    {
      class: ClaudecodePermissions,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
      },
    },
  ],
  [
    "cline",
    {
      class: ClinePermissions,
      meta: {
        supportsProject: true,
        supportsGlobal: false,
      },
    },
  ],
  [
    "codebuddy",
    {
      class: CodebuddyPermissions,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
      },
    },
  ],
  [
    "codewhale",
    {
      class: CodewhalePermissions,
      meta: {
        // Codewhale reads typed permission rules only from the global
        // `~/.codewhale/permissions.toml`. In the project, the enforced
        // `protected_invariants` of `.codewhale/constitution.json` hold writes
        // to protected paths (deny/ask only), and a deny on every shell
        // command sets `allow_shell = false` in `.codewhale/config.toml`.
        // https://github.com/Hmbown/Codewhale/blob/main/docs/AUTHORIZATION_ORDER.md
        // https://github.com/Hmbown/Codewhale/blob/main/docs/CONFIGURATION.md#enforced-repo-law-invariants
        supportsProject: true,
        supportsGlobal: true,
      },
    },
  ],
  [
    "codexcli",
    {
      class: CodexcliPermissions,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
      },
    },
  ],
  [
    "commandcode",
    {
      class: CommandcodePermissions,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
      },
    },
  ],
  [
    "continue",
    {
      class: ContinuePermissions,
      meta: {
        // The Continue CLI reads tool policies only from the user-scoped
        // `~/.continue/permissions.yaml`; there is no project-scoped
        // permissions file (mirrors the Goose adapter).
        // https://docs.continue.dev/cli/tool-permissions
        supportsProject: false,
        supportsGlobal: true,
      },
    },
  ],
  [
    "copilot",
    {
      class: CopilotPermissions,
      meta: {
        // GitHub Copilot Chat in VS Code has no standalone policy file; the
        // adapter manages the `chat.tools.*.autoApprove` maps,
        // `chat.permissions.default` and `chat.defaultConfiguration` in the
        // workspace `.vscode/settings.json`.
        // VS Code's user-scope settings.json is at a platform-dependent path
        // outside rulesync's home-relative global model, so only project scope
        // is supported.
        supportsProject: true,
        supportsGlobal: false,
      },
    },
  ],
  [
    "copilotcli",
    {
      class: CopilotcliPermissions,
      meta: {
        // The Copilot CLI keeps the canonical `webfetch` category in its
        // `deniedUrls` / `allowedUrls` lists: `.github/copilot/settings.json`
        // (repository, deny only — upstream accepts no `allowedUrls` there) and
        // `~/.copilot/settings.json` (user, both lists).
        supportsProject: true,
        supportsGlobal: true,
      },
    },
  ],
  [
    "crush",
    {
      class: CrushPermissions,
      meta: {
        // Crush's `permissions.allowed_tools` (no prompt) and
        // `options.disabled_tools` (hidden built-ins) live in
        // `<project>/crush.json` (or `.crush.json`) and
        // `~/.config/crush/crush.json`; both lists are tool-wide, so only
        // catch-all rules are written.
        // https://github.com/charmbracelet/crush/blob/main/docs/config/README.md
        supportsProject: true,
        supportsGlobal: true,
      },
    },
  ],
  [
    "cursor",
    {
      class: CursorPermissions,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
      },
    },
  ],
  [
    "deepagents",
    {
      class: DeepagentsPermissions,
      meta: {
        // dcode reads shell auto-approval from `[shell].allow_list` in the user
        // config `~/.deepagents/config.toml`; it has no project-level config
        // file, so there is no project scope to write.
        supportsProject: false,
        supportsGlobal: true,
      },
    },
  ],
  [
    "devin",
    {
      class: DevinPermissions,
      meta: {
        // Devin Local maps permissions onto the `permissions` block (allow/deny/
        // ask scope matchers) in the shared config file: `.devin/config.json`
        // (project) and `~/.config/devin/config.json` (global).
        supportsProject: true,
        supportsGlobal: true,
      },
    },
  ],
  [
    "factorydroid",
    {
      class: FactorydroidPermissions,
      meta: {
        // Factory Droid maps `bash` allow/deny rules onto
        // `commandAllowlist`/`commandDenylist` in the shared settings file:
        // `.factory/settings.json` (project) and `~/.factory/settings.json`
        // (global).
        supportsProject: true,
        supportsGlobal: true,
      },
    },
  ],
  [
    "fx",
    {
      class: FxPermissions,
      meta: {
        // fx reads permission rules only from the user settings file
        // `~/.fx/settings.json` (globally or per workspace there); a project
        // `.fx.json` cannot define them.
        // https://fx.sh/docs/configure-fx/permissions
        supportsProject: false,
        supportsGlobal: true,
      },
    },
  ],
  [
    "gitlabduo",
    {
      class: GitlabduoPermissions,
      meta: {
        // GitLab Duo CLI (10.5.0+) reads the `permissions` setting only from the
        // managed file and the user `~/.gitlab/duo/settings.json`; the project
        // settings files are deliberately excluded until upstream adds a
        // project-trust opt-in, so there is no project scope to write.
        supportsProject: false,
        supportsGlobal: true,
      },
    },
  ],
  [
    "goose",
    {
      class: GoosePermissions,
      meta: {
        // Goose persists per-tool permission overrides only in the global user
        // `~/.config/goose/permission.yaml`; there is no project-scoped Goose
        // permission file (mirrors the Rovodev adapter).
        supportsProject: false,
        supportsGlobal: true,
      },
    },
  ],
  [
    "grokbuild",
    {
      class: GrokbuildPermissions,
      meta: {
        // Grok's fine-grained `[permission]` rules live in `.grok/config.toml`
        // at both project (`./.grok/config.toml`) and user
        // (`~/.grok/config.toml`) scope. Grok documents that project configs
        // support permission rules ("Project configs are limited to MCP
        // servers, plugins, and permission rules, not full user configs" —
        // https://docs.x.ai/build/settings), so both scopes are generated.
        supportsProject: true,
        supportsGlobal: true,
      },
    },
  ],
  [
    "hermesagent",
    {
      class: HermesagentPermissions,
      meta: {
        supportsProject: false,
        supportsGlobal: true,
      },
    },
  ],
  [
    "kimchi",
    {
      class: KimchiPermissions,
      meta: {
        // `.kimchi/permissions.json` (project) and
        // `~/.config/kimchi/harness/permissions.json` (user).
        // https://github.com/getkimchi/kimchi/blob/v1.70.1/docs/permission-modes.md
        supportsProject: true,
        supportsGlobal: true,
      },
    },
  ],
  [
    "kimi-code",
    {
      class: KimiCodePermissions,
      meta: {
        // Kimi Code reads `[[permission.rules]]` from the user
        // `~/.kimi-code/config.toml` (global) and, since 2.6.0, from the
        // project-local `.kimi-code/local.toml` (project).
        supportsProject: true,
        supportsGlobal: true,
      },
    },
  ],
  [
    "junie",
    {
      class: JuniePermissions,
      meta: {
        // Junie CLI resolves exactly one allowlist path, the user
        // `~/.junie/allowlist.json` — it never reads a project-scope
        // `.junie/allowlist.json` (verified against release `2383.10`), so the
        // feature is global-only, mirroring the Junie hooks surface.
        supportsProject: false,
        supportsGlobal: true,
      },
    },
  ],
  [
    "kilo",
    {
      class: KiloPermissions,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
      },
    },
  ],
  [
    "kiro",
    {
      class: KiroPermissions,
      meta: {
        supportsProject: true,
        supportsGlobal: false,
      },
    },
  ],
  [
    // Kiro IDE and CLI share the same permissions files: the agent config
    // `.kiro/agents/default.json` in project scope, and the capability-based
    // `~/.kiro/settings/permissions.yaml` (IDE 1.0 / CLI V3) in global scope.
    "kiro-cli",
    {
      // `KiroCliScopedPermissions` only adds the `KIRO_HOME` relocation of the
      // global file.
      class: KiroCliScopedPermissions,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
      },
    },
  ],
  [
    "kiro-ide",
    {
      class: KiroScopedPermissions,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
      },
    },
  ],
  [
    "lettacode",
    {
      class: LettacodePermissions,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
      },
    },
  ],
  [
    "maki",
    {
      class: MakiPermissions,
      meta: {
        // `.maki/permissions.toml` (project) and
        // `~/.config/maki/permissions.toml` (user).
        // https://maki.sh/docs/permissions/
        supportsProject: true,
        supportsGlobal: true,
      },
    },
  ],
  [
    "mimocode",
    {
      class: MimocodePermissions,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
      },
    },
  ],
  [
    "omp",
    {
      class: OmpPermissions,
      meta: {
        // `tools.approval` and `bash.patterns` in `.omp/config.yml` (project)
        // and `<agent dir>/config.yml` (global; `~/.omp/agent` by default).
        supportsProject: true,
        supportsGlobal: true,
      },
    },
  ],
  [
    "opencode",
    {
      class: OpencodePermissions,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
      },
    },
  ],
  [
    "opencodev1",
    {
      class: Opencodev1Permissions,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
      },
    },
  ],
  [
    "pi",
    {
      class: PiPermissions,
      meta: {
        // `.pi/settings.json` (project) and `~/.pi/agent/settings.json`
        // (global); Pi layers a project `defaultTools` array on the global one
        // itself (plain names replace it, `+name` / `-name` entries adjust it).
        // Under `pi.enforceDeny`, `deny` rules go to the generated
        // `rulesync-permissions.ts` extension (`.pi/extensions/` /
        // `~/.pi/agent/extensions/`).
        supportsProject: true,
        supportsGlobal: true,
      },
    },
  ],
  [
    "pool",
    {
      class: PoolPermissions,
      meta: {
        // Pool's `tools.<name>.allow`/`deny` pattern lists and `paths`
        // entries live in `.poolside/settings.yaml` (project) and
        // `~/.config/poolside/settings.yaml` (global), the same file the MCP
        // servers are written to; the merge is in place.
        // https://docs.poolside.ai/settings-file-reference
        supportsProject: true,
        supportsGlobal: true,
      },
    },
  ],
  [
    "qoder",
    {
      class: QoderPermissions,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
      },
    },
  ],
  [
    "qodercn",
    {
      // Same `.qoder/settings.json` project file as Qoder; the user file is
      // `~/.qoder-cn/settings.json`.
      class: QodercnPermissions,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
      },
    },
  ],
  [
    "qwencode",
    {
      class: QwencodePermissions,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
      },
    },
  ],
  [
    "reasonix",
    {
      class: ReasonixPermissions,
      meta: {
        // Reasonix reads the `[permissions]` table from the same shared TOML
        // config the MCP adapter already writes: `./reasonix.toml` (project) /
        // `~/.reasonix/config.toml` (global).
        supportsProject: true,
        supportsGlobal: true,
      },
    },
  ],
  [
    "roo",
    {
      class: RooPermissions,
      meta: {
        // Roo Code is a VS Code extension: its committable command allow/deny
        // lists are the `roo-cline.allowedCommands` / `roo-cline.deniedCommands`
        // workspace settings in `.vscode/settings.json`, not a file in the
        // `.roo/` tree. The `roo-cline.*` spelling is the archived Roo lineage's
        // own, which is why this is a separate adapter from `zoocode` rather
        // than a shared one. VS Code's user-scope settings.json is at a
        // platform-dependent path outside rulesync's home-relative global
        // model, so only project scope is supported.
        supportsProject: true,
        supportsGlobal: false,
      },
    },
  ],
  [
    "rovo",
    {
      // Rovo CLI, the successor to Rovo Dev CLI, reads the same
      // `toolPermissions` block from `~/.rovo/config.yml`, not
      // `~/.rovodev/config.yml`. Global-only, like the rest of the `rovo` target.
      class: RovoPermissions,
      meta: {
        supportsProject: false,
        supportsGlobal: true,
      },
    },
  ],
  [
    "rovodev",
    {
      class: RovodevPermissions,
      meta: {
        // Rovo Dev reads the `toolPermissions` block of `config.yml` at both
        // scopes: the global `~/.rovodev/config.yml`, and the repo-committed
        // project `.rovodev/config.yml` documented by the Bitbucket Cloud
        // Agentic Pipelines guide (referenced via `config.path`, or
        // the `--config-file` CLI flag).
        supportsProject: true,
        supportsGlobal: true,
      },
    },
  ],
  [
    "tabnine",
    {
      class: TabninePermissions,
      meta: {
        // Tabnine CLI reads `tools.allowed` / `tools.exclude` from the shared
        // settings file `.tabnine/agent/settings.json` (project) /
        // `~/.tabnine/agent/settings.json` (user).
        // https://docs.tabnine.com/main/getting-started/tabnine-cli/features/settings/settings-reference
        supportsProject: true,
        supportsGlobal: true,
      },
    },
  ],
  [
    "takt",
    {
      class: TaktPermissions,
      meta: {
        // Takt gates tools with the coarse `default_permission_mode`
        // (readonly < edit < full) under `provider_profiles.<provider>` in the
        // shared config: `.takt/config.yaml` (project) and
        // `~/.takt/config.yaml` (global).
        supportsProject: true,
        supportsGlobal: true,
      },
    },
  ],
  [
    "vibe",
    {
      class: VibePermissions,
      meta: {
        supportsProject: true,
        supportsGlobal: true,
      },
    },
  ],
  [
    "warp",
    {
      class: WarpPermissions,
      meta: {
        // Warp reads command permissions only from the global user
        // `settings.toml` (`[agents.profiles]` allowlist/denylist); there is no
        // project-scoped Warp permissions file. The settings.toml path differs
        // per platform, resolved in WarpPermissions.getSettablePaths.
        supportsProject: false,
        supportsGlobal: true,
      },
    },
  ],
  [
    "warpcli",
    {
      class: WarpcliPermissions,
      meta: {
        // The standalone Warp Agent CLI reads permissions only from the
        // `default` execution profile in its own global `settings.toml`,
        // separate from the Warp app's. The path differs per platform,
        // resolved in WarpcliPermissions.getSettablePaths.
        // https://docs.warp.dev/agents/cli/permissions-and-profiles/
        supportsProject: false,
        supportsGlobal: true,
      },
    },
  ],
  [
    "zcode",
    {
      class: ZcodePermissions,
      meta: {
        // ZCode reads a `permission` block (`allowedTools`, `disallowedTools`,
        // `mode`, ...) from `<project>/.zcode/config.json` and
        // `~/.zcode/cli/config.json`, merged key by key with no trust step.
        // Undocumented; taken from the shipped runtime's config schema and
        // PermissionService (v3.14.3 through v4.2.0).
        supportsProject: true,
        supportsGlobal: true,
      },
    },
  ],
  [
    "zed",
    {
      class: ZedPermissions,
      meta: {
        // Zed maps permissions onto `agent.tool_permissions` in the shared
        // user settings file `~/.config/zed/settings.json`. Project scope is
        // unsupported: Zed parses `.zed/settings.json` as
        // `ProjectSettingsContent`, which has no `agent` field, so every
        // `agent.*` key written there is ignored.
        // https://github.com/zed-industries/zed/blob/main/crates/settings_content/src/project.rs
        supportsProject: false,
        supportsGlobal: true,
      },
    },
  ],
  [
    "trae",
    {
      class: TraePermissions,
      meta: {
        // TRAE keeps its permission policy in the user file
        // `~/.trae/permission/global.json`; there is no project-scoped one.
        supportsProject: false,
        supportsGlobal: true,
      },
    },
  ],
  [
    "zoocode",
    {
      class: ZoocodePermissions,
      meta: {
        // Zoo Code is a VS Code extension: its committable command allow/deny
        // lists are the `zoo-code.allowedCommands` / `zoo-code.deniedCommands`
        // workspace settings in `.vscode/settings.json`, not a file in the
        // `.roo/` tree. VS Code's user-scope settings.json is at a
        // platform-dependent path outside rulesync's home-relative global
        // model, so only project scope is supported.
        supportsProject: true,
        supportsGlobal: false,
      },
    },
  ],
  [
    "deepcode",
    {
      class: DeepcodePermissions,
      meta: {
        // DeepCode reads `security.permissions` from the project
        // `deepcode_config.json` and `~/.deepcode/deepcode_config.json`.
        // https://github.com/HKUDS/DeepCode/blob/main/docs/guide/configuration.md#permission-rules
        supportsProject: true,
        supportsGlobal: true,
      },
    },
  ],
]);

export class PermissionsProcessor extends FeatureProcessor {
  private readonly toolTarget: PermissionsProcessorToolTarget;
  private readonly global: boolean;

  protected override isGlobalScope(): boolean {
    return this.global;
  }

  protected override sweepsThroughInRootLinks(): boolean {
    return this.global;
  }

  constructor({
    outputRoot = process.cwd(),
    inputRoots,
    toolTarget,
    global = false,
    dryRun = false,
    logger,
  }: {
    outputRoot?: string;
    inputRoots?: readonly [string, ...string[]] | readonly string[];
    toolTarget: ToolTarget;
    global?: boolean;
    dryRun?: boolean;
    logger: Logger;
  }) {
    super({ outputRoot, inputRoots, dryRun, logger });
    const result = v.safeParse(PermissionsProcessorToolTargetSchema, toolTarget);
    if (!result.success) {
      throw new Error(
        `Invalid tool target for PermissionsProcessor: ${toolTarget}. ${formatError(result.error)}`,
      );
    }
    this.toolTarget = result.data;
    this.global = global;
  }

  async loadRulesyncFiles(): Promise<RulesyncFile[]> {
    // `inputRoots[i]` is a source tree itself (e.g. `/repo/.rulesync.local`);
    // permissions files live directly inside it (no implicit `.rulesync/`
    // prefix).
    //
    // Multi-root policy: the last root that provides a permissions file
    // wins the whole file (see the inputRoots plan).
    const paths = RulesyncPermissions.getSettablePaths();
    const relativePaths = getRulesyncSourceCandidates({ paths }).map(
      (candidate) => candidate.relativeFilePath,
    );
    try {
      const winningRoot = await pickLastRootWithFile({
        inputRoots: this.inputRoots,
        relativePaths,
        logger: this.logger,
        artifactName: "The permissions file",
      });
      const sourceTree = winningRoot ?? this.inputRoots[0];

      return [
        await RulesyncPermissions.fromFile({
          outputRoot: dirname(sourceTree),
          relativeDirPath: basename(sourceTree),
          validate: true,
        }),
      ];
    } catch (error) {
      this.reportRulesyncSourceLoadError({
        message: `Failed to load Rulesync permissions file (${RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH})`,
        error,
      });
      return [];
    }
  }

  async loadToolFiles({
    forDeletion = false,
  }: {
    forDeletion?: boolean;
  } = {}): Promise<ToolFile[]> {
    try {
      const factory = toolPermissionsFactories.get(this.toolTarget);
      if (!factory) throw new Error(`Unsupported tool target: ${this.toolTarget}`);

      // Permission settings live in shared config files that are never
      // deleted outright (see `ToolPermissions.isDeletable`); only a companion
      // file of the tool's own can be.
      if (forDeletion) {
        return (
          (await factory.class.getDeletableAuxiliaryFiles?.({
            outputRoot: this.outputRoot,
            global: this.global,
          })) ?? []
        );
      }

      const toolPermissions = await factory.class.fromFile({
        outputRoot: this.outputRoot,
        validate: true,
        global: this.global,
        logger: this.logger,
      });
      return [toolPermissions];
    } catch (error) {
      const message = `Failed to load permissions files for tool target: ${this.toolTarget}`;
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

  async convertRulesyncFilesToToolFiles(rulesyncFiles: RulesyncFile[]): Promise<ToolFile[]> {
    const rulesyncPermissions = rulesyncFiles.find(
      (f): f is RulesyncPermissions => f instanceof RulesyncPermissions,
    );
    if (!rulesyncPermissions) {
      throw new Error(`No ${RULESYNC_PERMISSIONS_RELATIVE_FILE_PATH} found.`);
    }

    const factory = toolPermissionsFactories.get(this.toolTarget);
    if (!factory) throw new Error(`Unsupported tool target: ${this.toolTarget}`);

    rulesyncPermissions.warnHiddenSharedRestrictions({
      toolTarget: this.toolTarget,
      categoryScope: PermissionsProcessor.getImportedCategoryScope(this.toolTarget),
      logger: this.logger,
    });
    // Apply the tool-scoped `{toolname}.permission` block (if any) so the
    // translator only ever sees the effective shared `permission` record.
    const effectivePermissions = rulesyncPermissions.forTarget({
      toolTarget: this.toolTarget,
      logger: this.logger,
    });

    const sourceError = factory.class.describeSourceError?.({
      config: effectivePermissions.getJson(),
    });
    if (sourceError !== undefined) {
      this.reportRulesyncSourceLoadError({
        message: `Failed to generate ${this.toolTarget} permissions, so none were written`,
        error: new Error(sourceError),
      });
      return [];
    }

    const toolPermissions = await factory.class.fromRulesyncPermissions({
      outputRoot: this.outputRoot,
      rulesyncPermissions: effectivePermissions,
      logger: this.logger,
      global: this.global,
    });
    const auxiliaryFiles =
      (await factory.class.getAuxiliaryFiles?.({
        outputRoot: this.outputRoot,
        config: effectivePermissions.getJson(),
        global: this.global,
        logger: this.logger,
      })) ?? [];
    return [toolPermissions, ...auxiliaryFiles];
  }

  async convertToolFilesToRulesyncFiles(toolFiles: ToolFile[]): Promise<RulesyncFile[]> {
    const permissions = toolFiles.filter((f): f is ToolPermissions => f instanceof ToolPermissions);
    return permissions.map((p) => p.toRulesyncPermissions({ logger: this.logger }));
  }

  /**
   * What an import of this tool would read back right after a generate of
   * `rulesyncPermissions` into a tool that had no files yet, worked out in
   * memory: the tool's file is built as generate builds it, under an empty
   * temporary root, so rules written natively in the tool's current files are
   * not part of it, and converted back, with every warning of both steps
   * silenced. `undefined` when either step fails. `onCategoryScope` is given
   * how the generated file names the categories it gives (see
   * `ToolPermissions.getImportedCategoryScope`). An import of the tool's file
   * does not know what the file was generated for; `withCategories` tells the
   * conversion, so that no key generate added on its own is read as the config's.
   */
  async readBackGenerated({
    rulesyncPermissions,
    withCategories = false,
    onCategoryScope,
  }: {
    rulesyncPermissions: RulesyncPermissions;
    withCategories?: boolean;
    onCategoryScope?: (categoryScope: (category: string) => PermissionCategoryScope) => void;
  }): Promise<Record<string, unknown> | undefined> {
    const factory = toolPermissionsFactories.get(this.toolTarget);
    if (!factory) return undefined;
    const silent = new ConsoleLogger({ silent: true });
    let emptyRoot: string | undefined;
    try {
      emptyRoot = await createTempDirectory("rulesync-permissions-baseline-");
      const outputRoot = emptyRoot;
      return await withFallbackLoggerTarget({
        logger: silent,
        operation: async () => {
          const generated = await factory.class.fromRulesyncPermissions({
            outputRoot,
            rulesyncPermissions: rulesyncPermissions.forTarget({
              toolTarget: this.toolTarget,
              logger: silent,
            }),
            logger: silent,
            global: this.global,
          });
          onCategoryScope?.((category) => generated.getImportedCategoryScope(category));
          const json: unknown = JSON.parse(
            generated
              .toImportedRulesyncPermissions({
                logger: silent,
                ...(withCategories && {
                  categories: Object.keys(rulesyncPermissions.getJson().permission ?? {}),
                }),
              })
              .getFileContent(),
          );
          return isRecord(json) ? json : undefined;
        },
      });
    } catch (error) {
      this.logger.debug(
        `Could not work out what a ${this.toolTarget} import reads back after a generate, so the import compares with the shared rules: ${formatError(error)}`,
      );
      return undefined;
    } finally {
      if (emptyRoot !== undefined) await removeTempDirectory(emptyRoot);
    }
  }

  /**
   * How `toolTarget`'s own `{tool}.permission` block names a category its
   * import reads back, for `RulesyncPermissions.mergeImportedJson`.
   */
  static getImportedCategoryScope(
    toolTarget: ToolTarget,
  ): ((category: string) => PermissionCategoryScope) | undefined {
    const result = v.safeParse(PermissionsProcessorToolTargetSchema, toolTarget);
    const factory = result.success ? toolPermissionsFactories.get(result.data) : undefined;
    return factory ? (category) => factory.class.importedCategoryScope(category) : undefined;
  }

  /**
   * Every permissions target supports import, so `importOnly` (kept for parity
   * with the other processors) does not narrow the list.
   */
  static getToolTargets({
    global = false,
  }: { global?: boolean; importOnly?: boolean } = {}): ToolTarget[] {
    return [...toolPermissionsFactories.entries()]
      .filter(([, f]) => (global ? f.meta.supportsGlobal : f.meta.supportsProject))
      .map(([target]) => target);
  }
}
