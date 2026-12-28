import * as v from "../utils/valibot.js";

/**
 * Permission action values.
 * - allow: Automatically permitted without confirmation
 * - ask: Requires user confirmation before execution
 * - deny: Blocked from execution
 */
export const PermissionActionSchema = v.picklist(["allow", "ask", "deny"]);
export type PermissionAction = v.InferOutput<typeof PermissionActionSchema>;

export function isPermissionAction(value: unknown): value is PermissionAction {
  return v.safeParse(PermissionActionSchema, value).success;
}

/**
 * Whether a key in a permission block — a category name or a pattern — is
 * blank, that is empty or only whitespace. Shared with the import-side filter
 * so the key the schema rejects and the key that filter removes can never
 * drift apart.
 */
export function isBlankPermissionKey(key: string): boolean {
  return key.trim().length === 0;
}

/**
 * A single permission pattern key.
 *
 * A blank pattern has no defensible meaning: it is a prefix of every command
 * and a substring of every path, so a target that honors it grants or denies
 * everything, while a target that filters it — Roo Code drops entries failing
 * `cmd.trim().length > 0` before the auto-approval decision reads the list —
 * silently ignores it. Rather than let each target decide, reject it here so
 * the mistake surfaces once, on the source file.
 */
const PermissionPatternSchema = v.pipe(
  v.string(),
  v.check((pattern) => !isBlankPermissionKey(pattern), "Permission pattern must not be blank"),
);

/**
 * A permission category key: the name of the tool surface a rules map applies
 * to (`bash`, `edit`, `webfetch`, ...).
 *
 * Blank is rejected for the same reason a blank pattern is, one step up. Every
 * translator reads categories by name, so `{"": {"git *": "allow"}}` reaches no
 * tool at all and the rules under it are silently dead — the mistake is only
 * visible as an entry missing from a generated config. Rejecting it here
 * surfaces it on the source file instead.
 */
const PermissionCategorySchema = v.pipe(
  v.string(),
  v.check((category) => !isBlankPermissionKey(category), "Permission category must not be blank"),
);

/**
 * Permission rules for a single tool category.
 * Keys are glob patterns matching tool input (commands, file paths, etc.).
 * Values are the permission action to apply when the pattern matches.
 *
 * @example
 * { "*": "ask", "git *": "allow", "rm *": "deny" }
 */
const PermissionRulesSchema = v.record(PermissionPatternSchema, PermissionActionSchema);

/**
 * Tool-scoped canonical `permission` block: the same shape as the shared
 * top-level `permission` record, but applied only to the tool whose override
 * key it appears under. During generation the categories placed here are
 * merged over the shared `permission` block per category (the tool-scoped
 * category replaces the shared one wholesale), mirroring how
 * `.rulesync/hooks.jsonc` merges `{toolname}.hooks` per event.
 *
 * @example
 * { "claudecode": { "permission": { "bash": { "git push *": "deny" } } } }
 */
const ToolScopedPermissionSchema = v.record(PermissionCategorySchema, PermissionRulesSchema);

/**
 * Generic tool-scoped override block for tools that have no tool-specific
 * override keys of their own; it carries only the canonical tool-scoped
 * `permission` block. Kept `looseObject` so future tool-specific keys can be
 * added without a schema break.
 */
const CanonicalPermissionsOverrideSchema = v.looseObject({
  permission: v.optional(ToolScopedPermissionSchema),
});

/**
 * The GitLab Duo CLI local sandbox policy, `~/.gitlab/duo/sandbox.json`
 * (generally available in Duo CLI 10.8.0). The file is user-only — there is no
 * project-level policy file — and Duo rejects any unknown key: an invalid file
 * makes sandboxed workflows and stdio MCP servers refuse to start, so every
 * level here is strict, surfacing a typo on the rulesync source instead.
 *
 * @see https://docs.gitlab.com/editor_extensions/local_sandbox/
 * @see https://gitlab.com/gitlab-org/editor-extensions/gitlab-lsp/-/blob/main/docs/developer/sandbox-user-config.md
 */
export const GitlabduoSandboxSchema = v.strictObject({
  filesystem: v.optional(
    v.strictObject({
      allowRead: v.optional(v.array(v.string())),
      denyRead: v.optional(v.array(v.string())),
      allowWrite: v.optional(v.array(v.string())),
      denyWrite: v.optional(v.array(v.string())),
    }),
  ),
  network: v.optional(
    v.strictObject({
      allowedDomains: v.optional(v.array(v.string())),
      deniedDomains: v.optional(v.array(v.string())),
      // Read by Duo CLI 10.3.0 and later (macOS only).
      allowLocalBinding: v.optional(v.boolean()),
    }),
  ),
  srt: v.optional(
    v.strictObject({
      enableWeakerNestedSandbox: v.optional(v.boolean()),
      ignoreViolations: v.optional(v.record(v.string(), v.array(v.string()))),
    }),
  ),
});
export type GitlabduoSandbox = v.InferOutput<typeof GitlabduoSandboxSchema>;

/**
 * Tool-scoped override block for GitLab Duo CLI: the canonical tool-scoped
 * `permission` block plus `sandbox`, the local sandbox policy written to
 * `~/.gitlab/duo/sandbox.json` by `--global` generate (see
 * {@link GitlabduoSandboxSchema}).
 */
const GitlabduoPermissionsOverrideSchema = v.looseObject({
  permission: v.optional(ToolScopedPermissionSchema),
  sandbox: v.optional(GitlabduoSandboxSchema),
});

/** The most domains Grok accepts in `[toolset.web_search] allowed_domains`. */
export const GROKBUILD_WEB_SEARCH_ALLOWED_DOMAINS_MAX = 5;

/**
 * The `[toolset.web_search]` / `[toolset.web_fetch]` domain lists of the Grok
 * Build user config (`~/.grok/config.toml`). Grok reads `[toolset]` from the
 * user config (plus managed config and requirements), never from a project
 * `.grok/config.toml`, so Rulesync writes these in global mode only.
 * `web_search.allowed_domains` (at most 5 entries) and
 * `web_search.excluded_domains` are mutually exclusive: when both are set Grok
 * keeps the allowlist and drops the blocklist with a warning. Either list is
 * authoritative over the model's own per-call allowlist.
 * `web_fetch.allowed_domains` replaces Grok's built-in `web_fetch` allowlist.
 *
 * An empty list removes that key from the user config on generate.
 *
 * @see https://docs.x.ai/build/settings/reference
 */
const GrokbuildToolsetOverrideSchema = v.looseObject({
  web_search: v.optional(
    v.looseObject({
      allowed_domains: v.optional(v.array(v.string())),
      excluded_domains: v.optional(v.array(v.string())),
    }),
  ),
  web_fetch: v.optional(
    v.looseObject({
      allowed_domains: v.optional(v.array(v.string())),
    }),
  ),
});
export type GrokbuildToolsetOverride = v.InferOutput<typeof GrokbuildToolsetOverrideSchema>;

/**
 * Tool-scoped override block for Grok Build (`grokbuild`): the canonical
 * tool-scoped `permission` block plus the `toolset` domain lists, which have
 * no canonical permission category (see {@link GrokbuildToolsetOverrideSchema}).
 *
 * @example
 * { "toolset": { "web_search": { "excluded_domains": ["reddit.com"] } } }
 */
const GrokbuildPermissionsOverrideSchema = v.looseObject({
  permission: v.optional(ToolScopedPermissionSchema),
  toolset: v.optional(GrokbuildToolsetOverrideSchema),
});

/**
 * One Codewhale `[[rules]]` record of `~/.codewhale/permissions.toml`, written
 * verbatim. Codewhale parses the file with unknown fields denied, so a single
 * misspelled key would make it reject every rule in the file; the record is
 * therefore strict here, surfacing the typo on the rulesync source instead.
 *
 * @see https://github.com/Hmbown/Codewhale/blob/main/docs/CONFIGURATION.md
 */
export const CodewhalePermissionRuleSchema = v.strictObject({
  tool: v.string(),
  command: v.optional(v.string()),
  command_exact: v.optional(v.boolean()),
  path: v.optional(v.string()),
  workspace: v.optional(v.string()),
  action: v.optional(PermissionActionSchema),
});
export type CodewhalePermissionRule = v.InferOutput<typeof CodewhalePermissionRuleSchema>;

/**
 * Tool-scoped override block for Codewhale. `rules` carries native records the
 * canonical category/pattern shape cannot express — a `workspace`-scoped rule,
 * a tool rulesync does not map, an exact-command deny — and is emitted ahead of
 * the rules converted from the canonical block.
 *
 * `auto_review` is the `[auto_review]` table of the user
 * `~/.codewhale/config.toml` (`reviewer_model`, `environment`,
 * `review_all_shell`, `[[auto_review.allow]]` / `[[auto_review.block]]`
 * rules, ...), written verbatim by `--global` generate only: Codewhale ignores
 * a project-scope `[auto_review]` table. Codewhale validates the table itself,
 * so only its shape (a table) is checked here.
 *
 * `approval_policy` and `sandbox_mode` are the top-level keys of the same
 * name in the `config.toml` of the active scope: the per-project
 * `.codewhale/config.toml` overlay (where Codewhale applies only a value that
 * tightens the user's posture) or the user `~/.codewhale/config.toml`. A value
 * outside Codewhale's closed vocabulary is skipped with a warning on generate,
 * so the schema only checks that each is a string.
 *
 * @see https://github.com/codewhale-hq/Codewhale/blob/main/docs/CONFIGURATION.md
 */
const CodewhalePermissionsOverrideSchema = v.looseObject({
  permission: v.optional(ToolScopedPermissionSchema),
  rules: v.optional(v.array(CodewhalePermissionRuleSchema)),
  auto_review: v.optional(v.looseObject({})),
  approval_policy: v.optional(v.string()),
  sandbox_mode: v.optional(v.string()),
});

/**
 * The values VS Code's `chat.permissions.default` setting accepts: the starting
 * permission level of new Local-harness chat sessions — `default` (Default
 * Permissions), `autoApprove` (Bypass Approvals) and `autopilot` (Autopilot).
 *
 * @see https://code.visualstudio.com/docs/agents/reference/ai-settings
 */
export const COPILOT_LOCAL_PERMISSION_LEVELS = ["default", "autoApprove", "autopilot"] as const;
export type CopilotLocalPermissionLevel = (typeof COPILOT_LOCAL_PERMISSION_LEVELS)[number];

/**
 * The starting permission level the `copilot.defaultPermissionMode` override
 * sets for new chat sessions: the {@link COPILOT_LOCAL_PERMISSION_LEVELS}, plus
 * `assisted` (Assisted permissions, GA for Copilot-harness sessions since VS
 * Code 1.144 and unavailable to Local sessions). Each value is written to both
 * `chat.permissions.default` (Local sessions) and the `approvals` / `mode` of
 * `chat.defaultConfiguration` (Copilot-harness sessions, VS Code 1.144+).
 *
 * @see https://code.visualstudio.com/updates/v1_144
 * @see https://github.com/microsoft/vscode/blob/1.144.0/src/vs/workbench/contrib/chat/browser/chat.shared.contribution.ts
 */
const COPILOT_DEFAULT_PERMISSION_MODES = [...COPILOT_LOCAL_PERMISSION_LEVELS, "assisted"] as const;
export type CopilotDefaultPermissionMode = (typeof COPILOT_DEFAULT_PERMISSION_MODES)[number];

/** `chat.agent.sandbox.enabled`: `"off"` or `"on"`. */
export const CopilotSandboxEnabledSchema = v.picklist(["off", "on"]);

/** `chat.agent.sandbox.fileSystem.userConfiguredPaths`. */
export const CopilotSandboxUserConfiguredPathsSchema = v.strictObject({
  readwritePaths: v.optional(v.array(v.string())),
  readonlyPaths: v.optional(v.array(v.string())),
  deniedPaths: v.optional(v.array(v.string())),
});

/**
 * `chat.agent.sandbox.credentials.envVars` (VS Code 1.146+): environment
 * variable names (never their secret values) mapped to the HTTPS hosts the
 * Agent Host sandbox may inject each value into. Inside the sandbox the
 * variable is masked.
 *
 * @see https://code.visualstudio.com/docs/agents/run/agent-sandboxing
 */
export const CopilotSandboxCredentialEnvVarsSchema = v.record(
  v.string(),
  v.strictObject({
    injectHosts: v.array(v.string()),
  }),
);

/**
 * The Agent Host sandbox settings VS Code 1.141 settled on, as a nested object
 * whose path mirrors the dotted setting key under `chat.agent.sandbox.` — e.g.
 * `network.allowNetwork` writes `chat.agent.sandbox.network.allowNetwork`.
 * Only the documented, registered keys are accepted; the deprecated 1.138
 * shapes (`chat.agent.sandbox.allowNetwork`, `.fileSystem.linux|mac|windows`)
 * are not modeled, since the Agent Host ignores them.
 *
 * @see https://code.visualstudio.com/docs/agents/run/agent-sandboxing
 * @see https://code.visualstudio.com/docs/agents/reference/ai-settings
 */
const CopilotSandboxSchema = v.strictObject({
  enabled: v.optional(CopilotSandboxEnabledSchema),
  network: v.optional(
    v.strictObject({
      allowNetwork: v.optional(v.boolean()),
      allowLocalNetwork: v.optional(v.boolean()),
    }),
  ),
  allowUnsandboxedCommands: v.optional(v.boolean()),
  mcpServers: v.optional(v.boolean()),
  lspServers: v.optional(v.boolean()),
  credentials: v.optional(
    v.strictObject({
      authenticategit: v.optional(v.boolean()),
      authenticategh: v.optional(v.boolean()),
      envVars: v.optional(CopilotSandboxCredentialEnvVarsSchema),
    }),
  ),
  fileSystem: v.optional(
    v.strictObject({
      allowDevToolAccess: v.optional(v.boolean()),
      userConfiguredPaths: v.optional(CopilotSandboxUserConfiguredPathsSchema),
    }),
  ),
});
export type CopilotSandbox = v.InferOutput<typeof CopilotSandboxSchema>;

/**
 * Tool-scoped override block for GitHub Copilot in VS Code.
 * `defaultPermissionMode` writes the workspace `chat.permissions.default`
 * and `chat.defaultConfiguration` settings, and `sandbox` writes the `chat.agent.sandbox.*` settings; neither
 * has a canonical category.
 */
const CopilotPermissionsOverrideSchema = v.looseObject({
  permission: v.optional(ToolScopedPermissionSchema),
  defaultPermissionMode: v.optional(v.picklist(COPILOT_DEFAULT_PERMISSION_MODES)),
  sandbox: v.optional(CopilotSandboxSchema),
});

/**
 * The permission mode the GitHub Copilot CLI starts new interactive sessions
 * in (`defaultPermissionMode` of `~/.copilot/settings.json`): `manual` prompts
 * for every request not already allowed, `assisted` lets a model review
 * eligible requests (Assisted Permissions, non-experimental since v1.0.104),
 * and `allow-all` is equivalent to `--allow-all`. These are the CLI's own
 * values and differ from the VS Code `copilot` target's
 * {@link COPILOT_DEFAULT_PERMISSION_MODES}.
 *
 * @see https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-config-dir-reference
 */
export const COPILOTCLI_DEFAULT_PERMISSION_MODES = ["manual", "assisted", "allow-all"] as const;
export type CopilotcliDefaultPermissionMode = (typeof COPILOTCLI_DEFAULT_PERMISSION_MODES)[number];

/**
 * `sandbox.credentials.envVars` of the Copilot CLI: environment variable names
 * (never their values) mapped to the non-empty list of HTTPS hosts the sandbox
 * may inject each value into.
 *
 * @see https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-config-dir-reference
 */
export const CopilotcliSandboxCredentialEnvVarsSchema = v.record(
  v.string(),
  v.strictObject({
    injectHosts: v.pipe(v.array(v.string()), v.minLength(1)),
  }),
);

/**
 * A whole-field environment variable reference (`${VAR}` or `$VAR`), the only
 * form a proxy password may be authored in: a literal would be written to
 * `settings.json` in plain text, and `.rulesync/` is usually committed.
 */
export const COPILOTCLI_ENV_VAR_REFERENCE_PATTERN =
  /^\$(?:\{[A-Za-z_][A-Za-z0-9_]*\}|[A-Za-z_][A-Za-z0-9_]*)$/;

/**
 * `sandbox.userPolicy.network.proxy` of the Copilot CLI: the upstream proxy
 * sandboxed traffic reaches through the CLI's built-in local proxy. `password`
 * accepts only an environment variable reference, never a literal secret.
 */
export const CopilotcliSandboxProxySchema = v.strictObject({
  url: v.string(),
  username: v.optional(v.string()),
  password: v.optional(
    v.pipe(
      v.string(),
      v.regex(
        COPILOTCLI_ENV_VAR_REFERENCE_PATTERN,
        "must be a whole-field ${VAR} or $VAR environment variable reference; set a literal password through /sandbox",
      ),
    ),
  ),
});

/** The operating systems `sandbox.userPolicy.filesystem.platforms` has a branch for. */
export const COPILOTCLI_SANDBOX_PLATFORMS = ["windows", "linux", "macos"] as const;

const CopilotcliSandboxFilesystemPathsSchema = v.looseObject({
  readonlyPaths: v.optional(v.array(v.string())),
  readwritePaths: v.optional(v.array(v.string())),
  deniedPaths: v.optional(v.array(v.string())),
  enumeratePaths: v.optional(v.array(v.string())),
});

/**
 * The user-scope `sandbox` block of `~/.copilot/settings.json`, with the same
 * nested shape the CLI stores. Only the keys the CLI config-dir reference,
 * changelog and published types document are accepted: `enumeratePaths` (v1.0.108),
 * `seatbelt.extraMachLookups` (v1.0.115) and `network.extraCaCertificates`
 * (v1.0.117) come from the changelog, and `sandboxMcpServers`,
 * `sandboxLspServers`, `allowDevToolAccess` and `addCurrentWorkingDirectory`
 * are named in the managed `sandbox` row and set by users in `/sandbox`.
 * `computerUseBypass`, `sandboxExtensions`, `userPolicy.capabilities`,
 * `filesystem.platforms` and `seatbelt.extraMachRegisters` come from the
 * `SandboxConfig` type GitHub publishes. Its `allowTempStorage` is left out,
 * because CLI v1.0.129 does not list it among its `settings.json` keys.
 * Managed-only keys (`sandbox.failIfUnavailable`) are not modeled.
 *
 * The objects are loose: the CLI adds sandbox keys every few releases, and a
 * strict object would fail the whole permissions file, for every target, on
 * one of them. An unknown key fails the Copilot CLI target only (see
 * `CopilotcliPermissions.describeSourceError`).
 * `credentials` entries and `proxy` stay strict, since they name secrets.
 *
 * @see https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-config-dir-reference
 * @see https://github.com/github/copilot-cli/blob/main/changelog.md
 * @see https://github.com/github/copilot-sdk/blob/v2.0.16/nodejs/src/generated/rpc.ts (`SandboxConfig`)
 */
const CopilotcliSandboxSchema = v.looseObject({
  enabled: v.optional(v.boolean()),
  allowBypass: v.optional(v.boolean()),
  sandboxMcpServers: v.optional(v.boolean()),
  computerUseBypass: v.optional(v.boolean()),
  sandboxLspServers: v.optional(v.boolean()),
  sandboxExtensions: v.optional(v.boolean()),
  allowDevToolAccess: v.optional(v.boolean()),
  addCurrentWorkingDirectory: v.optional(v.boolean()),
  auth: v.optional(
    v.looseObject({
      git: v.optional(v.boolean()),
      gh: v.optional(v.boolean()),
    }),
  ),
  credentials: v.optional(
    v.looseObject({
      envVars: v.optional(CopilotcliSandboxCredentialEnvVarsSchema),
    }),
  ),
  userPolicy: v.optional(
    v.looseObject({
      network: v.optional(
        v.looseObject({
          allowOutbound: v.optional(v.boolean()),
          allowLocalNetwork: v.optional(v.boolean()),
          proxy: v.optional(CopilotcliSandboxProxySchema),
          allowedHosts: v.optional(v.array(v.string())),
          blockedHosts: v.optional(v.array(v.string())),
          extraCaCertificates: v.optional(v.array(v.string())),
        }),
      ),
      filesystem: v.optional(
        v.looseObject({
          readonlyPaths: v.optional(v.array(v.string())),
          readwritePaths: v.optional(v.array(v.string())),
          deniedPaths: v.optional(v.array(v.string())),
          enumeratePaths: v.optional(v.array(v.string())),
          platforms: v.optional(
            v.looseObject({
              windows: v.optional(CopilotcliSandboxFilesystemPathsSchema),
              linux: v.optional(CopilotcliSandboxFilesystemPathsSchema),
              macos: v.optional(CopilotcliSandboxFilesystemPathsSchema),
            }),
          ),
        }),
      ),
      seatbelt: v.optional(
        v.looseObject({
          keychainAccess: v.optional(v.boolean()),
          extraMachLookups: v.optional(v.array(v.string())),
          extraMachRegisters: v.optional(v.array(v.string())),
        }),
      ),
      capabilities: v.optional(v.array(v.string())),
    }),
  ),
});
export type CopilotcliSandbox = v.InferOutput<typeof CopilotcliSandboxSchema>;

/**
 * The keys the `copilotcli` override understands. Any other key is accepted by
 * the loose schema (so a config written for a newer rulesync still loads) but
 * is reported as ignored on generate.
 */
export const COPILOTCLI_PERMISSIONS_OVERRIDE_KEYS = [
  "permission",
  "defaultPermissionMode",
  "sandbox",
  "disabledSkills",
  "disabledSubagents",
] as const;

/**
 * Tool-scoped override block for the GitHub Copilot CLI. None of these keys has
 * a canonical category:
 * - `defaultPermissionMode` writes the user-scope `defaultPermissionMode` key
 *   of `~/.copilot/settings.json`; the repository settings file does not
 *   accept it.
 * - `sandbox` writes the user-scope `sandbox` block of
 *   `~/.copilot/settings.json`; sandbox settings are not repository-overridable.
 * - `disabledSkills` writes `disabledSkills` at both scopes (the repository
 *   list is merged into the user list as a union).
 * - `disabledSubagents` writes the user-scope `subagents.disabledSubagents`.
 */
const CopilotcliPermissionsOverrideSchema = v.looseObject({
  permission: v.optional(ToolScopedPermissionSchema),
  defaultPermissionMode: v.optional(v.picklist(COPILOTCLI_DEFAULT_PERMISSION_MODES)),
  sandbox: v.optional(CopilotcliSandboxSchema),
  disabledSkills: v.optional(v.array(v.string())),
  disabledSubagents: v.optional(v.array(v.string())),
});

/**
 * oh-my-pi's `tools.approvalMode` values: the tool tiers it auto-approves
 * before prompting. `always-ask` auto-approves only read-only tools,
 * `always-ask-cached` (Ask and remember) also prompts before file reads and
 * lets a prompt remember the granted file or folder, `write` also
 * auto-approves workspace writes, and `yolo` (oh-my-pi's default) every tier.
 *
 * @see https://github.com/can1357/oh-my-pi/blob/main/docs/approval-mode.md
 */
export const OMP_APPROVAL_MODES = ["always-ask", "always-ask-cached", "write", "yolo"] as const;
export type OmpApprovalMode = (typeof OMP_APPROVAL_MODES)[number];

/**
 * oh-my-pi's `toolInterceptor` block (v19.4.1+): `enabled` and the `rules`
 * that catch a tool call before the approval prompt (a regex `pattern` and/or
 * a judge-model `question`) and redirect the agent with a `message`. Rules are
 * written verbatim, so every rule shape oh-my-pi accepts (path-scoped wrappers
 * included) passes through.
 *
 * @see https://github.com/can1357/oh-my-pi/blob/v19.4.1/docs/settings.md
 */
export const OmpToolInterceptorSchema = v.looseObject({
  enabled: v.optional(v.boolean()),
  rules: v.optional(v.array(v.unknown())),
});

/**
 * Tool-scoped override block for oh-my-pi (`omp`). `approvalMode` writes the
 * `tools.approvalMode` key of `config.yml`, `restrictedFolders` the
 * `tools.restrictedFolders` list (folders where every action prompts in every
 * approval mode, `yolo` included), and `toolInterceptor` the top-level
 * `toolInterceptor` block (rules that redirect the agent with guidance rather
 * than allow or deny); none has a canonical category.
 */
const OmpPermissionsOverrideSchema = v.looseObject({
  permission: v.optional(ToolScopedPermissionSchema),
  approvalMode: v.optional(v.picklist(OMP_APPROVAL_MODES)),
  restrictedFolders: v.optional(v.array(v.string())),
  toolInterceptor: v.optional(OmpToolInterceptorSchema),
});
export type OmpPermissionsOverride = v.InferOutput<typeof OmpPermissionsOverrideSchema>;

/**
 * One `[[skills.config]]` entry of Kimi's user `config.toml`. Kimi requires
 * `enabled` and exactly one non-empty `name` or `path`, and rejects the whole
 * `[skills]` table otherwise, so the same rule is checked here.
 *
 * @see https://github.com/MoonshotAI/kimi-code/blob/%40moonshot-ai/kimi-code%402.10.1/packages/agent-core-v2/src/features/skill/catalog/configSection.ts
 */
export const KimiCodeSkillConfigEntrySchema = v.pipe(
  v.looseObject({
    name: v.optional(v.pipe(v.string(), v.minLength(1))),
    path: v.optional(v.pipe(v.string(), v.minLength(1))),
    enabled: v.boolean(),
  }),
  v.check(
    (entry) => (entry.name === undefined) !== (entry.path === undefined),
    'A Kimi Code skills.config entry needs exactly one of "name" or "path"',
  ),
);

const KimiCodePermissionsOverrideSchema = v.looseObject({
  permission: v.optional(ToolScopedPermissionSchema),
  defaultPermissionMode: v.optional(v.picklist(["manual", "yolo", "auto"])),
  /**
   * Kimi's `[permission] dangerous_command_guard` switch (Kimi Code 0.40.0,
   * default `true`). Since Kimi Code 2.3.0, `false` turns off every built-in
   * guard confirmation policy: dangerous commands (`rm -rf`, `shutdown` and the
   * like), sensitive-file access (`.env`, `id_rsa`, ...) and git control-path
   * access. Before 2.3.0 it only covered dangerous commands. A matching `allow`
   * rule outranks the guards (dangerous commands since 2.11.0), so an authored
   * `true` keeps canonical catch-all allows of the guarded tools out of the
   * generated rules.
   *
   * @see https://moonshotai.github.io/kimi-code/en/configuration/config-files.html#permission
   * @see https://github.com/MoonshotAI/kimi-code/pull/4250
   */
  dangerousCommandGuard: v.optional(v.boolean()),
  rules: v.optional(
    v.array(
      v.looseObject({
        decision: PermissionActionSchema,
        pattern: v.string(),
        scope: v.optional(v.picklist(["turn-override", "session-runtime", "project", "user"])),
        reason: v.optional(v.string()),
      }),
    ),
  ),
  /**
   * Kimi's `[tools]` section: a separate enforcement layer from
   * `[[permission.rules]]`. A rule prompts; this removes the tool from every
   * agent in every session, so the model never sees it. Entries use the same
   * syntax as an agent file's `tools`/`disallowedTools` — exact built-in names
   * and `mcp__server__*` globs — which is not the canonical
   * `category`/`pattern` shape, hence a native passthrough block.
   *
   * @see https://moonshotai.github.io/kimi-code/en/configuration/config-files.html#tools
   */
  tools: v.optional(
    v.looseObject({
      enabled: v.optional(v.array(v.string())),
      disabled: v.optional(v.array(v.string())),
    }),
  ),
  /**
   * Kimi's `[skills]` table (Kimi Code 2.10.1): `[[skills.config]]` entries
   * that turn a discovered skill off (or back on) by `name` or by the absolute
   * `path` of its `SKILL.md`, without editing the skill. The last matching
   * entry wins. Global scope only, like the Codex CLI `skills` override.
   *
   * @see https://moonshotai.github.io/kimi-code/en/configuration/config-files.html#skills
   * @see https://github.com/MoonshotAI/kimi-code/pull/6135
   */
  skills: v.optional(
    v.looseObject({
      config: v.optional(v.array(KimiCodeSkillConfigEntrySchema)),
    }),
  ),
});

/**
 * OpenCode-specific permission value. Unlike the shared canonical block, which
 * only accepts a pattern-to-action map, OpenCode also allows a bare action
 * string that applies to the whole category (e.g. `"external_directory": "deny"`).
 * This mirrors OpenCode's own permission schema in `opencode-permissions.ts`.
 */
const OpencodeOverridePermissionValueSchema = v.union([
  PermissionActionSchema,
  PermissionRulesSchema,
]);

/**
 * Tool-scoped override block for OpenCode. Permission categories placed here
 * (e.g. OpenCode-only categories such as `external_directory`) are emitted only
 * into OpenCode's config and never leak into other tools' permission files. It
 * also lets a shared category be overridden with an OpenCode-specific value.
 * Kept `looseObject` so future OpenCode categories are accepted.
 *
 * @example
 * { "permission": { "external_directory": "deny", "webfetch": "allow" } }
 */
const OpencodePermissionsOverrideSchema = v.looseObject({
  permission: v.optional(v.record(PermissionCategorySchema, OpencodeOverridePermissionValueSchema)),
});
export type OpencodePermissionsOverride = v.InferOutput<typeof OpencodePermissionsOverrideSchema>;

/**
 * Tool-scoped override block for Hermes Agent. Keys placed here are deep-merged
 * into Hermes's `~/.hermes/config.yaml` and never leak into other tools' configs.
 * It carries Hermes-specific approval/security controls that have no canonical
 * permission category — e.g. `approvals` (`mode`, `cron_mode`, ...),
 * `security` (`allow_private_urls`, ...), `skills.write_approval`,
 * `memory.write_approval`. Kept `looseObject` (a verbatim passthrough) so any
 * current or future Hermes config key can be authored without modeling each one.
 *
 * @example
 * { "approvals": { "mode": "smart" }, "security": { "allow_private_urls": false } }
 */
const HermesPermissionsOverrideSchema = v.looseObject({
  permission: v.optional(ToolScopedPermissionSchema),
});

/**
 * Tool-scoped override block for Cline. Cline's `command-permissions.json`
 * carries a single global `allowRedirects` boolean (gates shell redirection
 * operators `>`/`>>`/`<`) that has no per-command dimension and therefore no
 * canonical permission category. Placing it here lets users author it
 * declaratively; it is emitted only into Cline's config. Kept `looseObject` so
 * future Cline-only knobs can be added.
 *
 * @example
 * { "allowRedirects": true }
 */
const ClinePermissionsOverrideSchema = v.looseObject({
  permission: v.optional(ToolScopedPermissionSchema),
  allowRedirects: v.optional(v.boolean()),
});

/**
 * Tool-scoped override block for Kilo Code (an OpenCode fork). Kilo's permission
 * object is a free-form record with tool-specific keys that have no canonical
 * category — OpenCode-inherited ones (`external_directory`, `doom_loop`, `lsp`,
 * `question`, `todowrite`, `skill`, `task`, `list`) and Kilo-unique ones
 * (`agent_manager`, `notebook_read`, `notebook_edit`, `notebook_execute`,
 * `repo_clone`, `repo_overview`). Placing them here makes them authorable and
 * portable and keeps them out of other tools' configs. Mirrors the OpenCode
 * override; each value may be a bare action string or a pattern map.
 *
 * `sandbox` is the sibling top-level block that governs the sandbox Kilo runs
 * commands in: `enabled` (boolean), `network` (`"deny"` and friends),
 * `allowed_hosts` (a list of `host` / `host:port` destination exceptions) and
 * `writable_paths`. It has no canonical permission category, so it is authored
 * here and emitted only for Kilo.
 *
 * Upstream restricts what a *project* config may say: `allowed_hosts` and
 * `writable_paths` are honored from the global config only, and a project
 * config may merely tighten (`enabled: true`, `network: "deny"`) — a
 * project-level network denial even clears the global destination exceptions.
 * rulesync mirrors that: at project scope only `enabled` and `network` are
 * written, and the rest are dropped with a warning rather than emitted into a
 * file Kilo would ignore.
 *
 * @example
 * { "permission": { "external_directory": "deny", "doom_loop": "ask" } }
 * @example
 * { "sandbox": { "enabled": true, "network": "deny" } }
 * @see https://kilo.ai/docs/getting-started/settings/sandboxing
 */
const KiloPermissionsOverrideSchema = v.looseObject({
  permission: v.optional(v.record(PermissionCategorySchema, OpencodeOverridePermissionValueSchema)),
  sandbox: v.optional(v.looseObject({})),
});
export type KiloPermissionsOverride = v.InferOutput<typeof KiloPermissionsOverrideSchema>;

/**
 * Tool-scoped override block for Claude Code. Claude Code's `permissions` object
 * (in `.claude/settings.json`) carries non-list fields that have no canonical
 * permission category — `defaultMode` (the session-start permission mode) and
 * `additionalDirectories` (extra working directories) being the primary ones.
 * Fields placed under `claudecode.permissions` are merged into the settings
 * `permissions` object and emitted only for Claude Code, while the shared
 * `permission` block continues to drive the `allow`/`ask`/`deny` arrays. Kept a
 * `looseObject` passthrough so any current or future `permissions` field can be
 * authored without modeling each one; the managed `allow`/`ask`/`deny` arrays are
 * ignored here (rulesync owns them).
 *
 * `sandbox` is the sibling top-level settings subtree that governs the sandbox
 * Claude Code runs commands in (`sandbox.network.*`, `sandbox.filesystem.*`,
 * `sandbox.credentials`, `sandbox.allowAppleEvents`, ...). It has no canonical
 * permission category either — it constrains how a permitted command runs
 * rather than which commands are permitted — so it is a loose passthrough on
 * the same terms, merged into the top level of `.claude/settings.json`.
 *
 * Any other key is a plain top-level `settings.json` key (`editorMode`, `env`,
 * `model`, ...), deep-merged into the generated file verbatim so settings
 * Claude Code adds faster than an allowlist can track stay authorable.
 * The exceptions are the keys another feature owns (`hooks`) and `$schema`.
 * Keys the target file cannot honor — `Managed`-only and `~/.claude.json`-only
 * keys in either scope, plus user-scope keys at project scope — are dropped
 * with a warning rather than written where they would never apply. So are the
 * keys whose value is a command Claude Code executes (`apiKeyHelper`,
 * `statusLine`, ...): this file is shareable via `rulesync fetch`, and a file
 * named for restricting things is not where a command belongs — author those
 * in `.rulesync/hooks.jsonc` instead.
 *
 * @example
 * { "permissions": { "defaultMode": "acceptEdits", "additionalDirectories": ["../shared"] } }
 * @example
 * { "sandbox": { "network": { "allowedDomains": ["example.com"], "strictAllowlist": true } } }
 * @example
 * { "editorMode": "vim", "env": { "MY_VAR": "1" } }
 * @see https://code.claude.com/docs/en/sandboxing
 * @see https://code.claude.com/docs/en/settings-reference
 */
const ClaudecodePermissionsOverrideSchema = v.looseObject({
  permission: v.optional(ToolScopedPermissionSchema),
  permissions: v.optional(v.looseObject({})),
  sandbox: v.optional(v.looseObject({})),
});

/**
 * Tool-scoped override block for Command Code. The `permissions` object of
 * `.commandcode/settings.json` carries three documented non-list fields with
 * no canonical permission category: `defaultMode` (the session-start mode:
 * `default`, `accept-edits`, `plan`, `yolo` or `dont-ask`, plus the aliases
 * Command Code accepts such as `bypassPermissions` or `acceptEdits`),
 * `additionalDirectories` (extra directories treated as inside the workspace)
 * and `disableBypass` (`"disable"` or `true` makes `yolo` impossible to enter). Only
 * these three are written; the managed `allow`/`ask`/`deny` lists stay driven
 * by the shared `permission` block, and any other key placed here is ignored
 * with a warning. Values that widen trust are written with a warning.
 *
 * @example
 * { "permissions": { "defaultMode": "plan", "disableBypass": true } }
 * @see https://commandcode.ai/docs/permissions
 */
const CommandcodePermissionsFieldsSchema = v.looseObject({
  defaultMode: v.optional(v.string()),
  additionalDirectories: v.optional(v.array(v.string())),
  disableBypass: v.optional(v.union([v.literal("disable"), v.boolean()])),
});

const CommandcodePermissionsOverrideSchema = v.looseObject({
  permission: v.optional(ToolScopedPermissionSchema),
  permissions: v.optional(CommandcodePermissionsFieldsSchema),
});

/**
 * Tool-scoped override block for Mistral Vibe. Vibe's per-tool `BaseToolConfig`
 * carries a `sensitive_patterns` list — patterns that escalate to ASK even when
 * the tool's base permission is ALWAYS (allow). The canonical model can only set
 * a pattern to a single `allow`/`ask`/`deny`, so an "allow by default but ask on
 * these patterns" escalation cannot be expressed. Entries under
 * `vibe.permission.<category>.sensitive_patterns` carry that list per canonical
 * category; the shared `permission` block still drives the base permission and
 * allow/deny lists. Keyed by canonical category (e.g. `bash`, `edit`).
 *
 * Vibe's top-level `enabled_tools` is an **exclusive** allowlist — when set,
 * only the listed tools (name or pattern) are active and every other builtin
 * and MCP tool is off. That narrowing cannot be derived from canonical `allow`
 * rules (an allow grants one tool without revoking the rest), so the list is
 * only ever authored explicitly here, verbatim in Vibe's tool-name vocabulary,
 * and round-trips through this override on import.
 *
 * `allowlist_mode` picks the key canonical `allow` patterns are written to.
 * `"replace"` (the default) writes `allowlist`, which REPLACES the tool's
 * built-in defaults (Vibe's read-only shell commands such as `cat`, `ls`,
 * `git status`) and, since Vibe v3.2.0, the `allowlist_extra` additions of the
 * lower config layers (the user's "Always allow" choices). `"extend"` writes
 * `allowlist_extra` instead (Vibe v3.2.0+), which adds to them and keeps both;
 * older Vibe builds ignore that key. In `"extend"` mode an `allowlist` already on
 * disk is folded into `allowlist_extra`, so the defaults apply again.
 *
 * @example
 * { "permission": { "bash": { "sensitive_patterns": ["rm *", "sudo *"] } } }
 * @example
 * { "enabled_tools": ["bash", "read_file", "grep"] }
 * @example
 * { "allowlist_mode": "extend" }
 * @see https://github.com/mistralai/mistral-vibe/blob/v3.2.0/vibe/core/config/builder.py
 */
const VibePermissionsOverrideSchema = v.looseObject({
  permission: v.optional(
    v.record(
      PermissionCategorySchema,
      v.looseObject({ sensitive_patterns: v.optional(v.array(v.string())) }),
    ),
  ),
  enabled_tools: v.optional(v.array(v.string())),
  allowlist_mode: v.optional(v.picklist(["replace", "extend"])),
});
export type VibePermissionsOverride = v.InferOutput<typeof VibePermissionsOverrideSchema>;

/**
 * Tool-scoped override block for Cursor CLI. Cursor's `cli.json` carries scalar
 * autonomy settings with no canonical permission category — `approvalMode`
 * (`allowlist` | `auto-review` | `unrestricted`) and a `sandbox` object
 * (`mode`/`networkAccess`). Fields placed here are merged into the top level of
 * `~/.cursor/cli-config.json` and emitted only for Cursor, while the shared
 * `permission` block continues to drive the `permissions.allow`/`permissions.deny`
 * arrays. Kept a `looseObject` so extra config keys can be authored (they are
 * merged verbatim on generate); `sandbox`'s accepted values are not documented
 * so it passes through verbatim.
 *
 * These are **global-only** settings: Cursor documents that "Only permissions
 * can be configured at the project level. All other CLI settings must be set
 * globally", so a project generate skips them with a warning instead of writing
 * keys `.cursor/cli.json` would ignore. Author them with `--global`.
 *
 * Note: only `approvalMode` and `sandbox` round-trip back on import — other keys
 * authored here reach the global config on generate but are not re-extracted.
 *
 * `ideAllowlists` is rulesync's own opt-in, never written to the CLI config:
 * when `true`, the canonical `bash` and MCP allow rules are also written to the
 * Cursor IDE (Agents Window) allowlists `terminalAllowlist` / `mcpAllowlist` in
 * `.cursor/permissions.json` (project) or `~/.cursor/permissions.json`
 * (global). Off by default because a key present there replaces the
 * corresponding in-app allowlist entirely.
 *
 * @example
 * { "approvalMode": "auto-review", "ideAllowlists": true }
 */
const CursorPermissionsOverrideSchema = v.looseObject({
  permission: v.optional(ToolScopedPermissionSchema),
  // @see https://docs.grok.com/build/agents-window/reference/permissions
  ideAllowlists: v.optional(v.boolean()),
  // The legacy Cursor CLI (`cursor-agent`) config keys. The former reference
  // page (https://cursor.com/docs/cli/reference/configuration) now redirects
  // to the Grok Build Terminal UI docs.
  approvalMode: v.optional(v.picklist(["allowlist", "auto-review", "unrestricted"])),
  // Deliberately NOT an enum: the CLI config reference documents `mode` and
  // `networkAccess` as plain strings without enumerating their accepted values.
  sandbox: v.optional(v.looseObject({})),
});

/**
 * Tool-scoped override block for Qwen Code. Qwen's `settings.json` exposes
 * autonomy/sandbox controls with no canonical permission category — under
 * `tools` (`approvalMode` = plan/default/auto-edit/auto/yolo, `autoAccept`,
 * `sandbox`, `sandboxImage`, `disabled`, `visible`, `eager`, `listDirectory`,
 * `todoWrite`, `codeModeOnly`, `freeform`, `workflowsEnabled`, `workflowNameOnly`,
 * `executionSandbox`, `lspEnabled`) and
 * `security` (`folderTrust`, `allowedHttpHookUrls`, `allowPrivateNetworkHooks`,
 * `allowedInsecureVoiceBaseUrls`) and `skills` (the skill kill-switches
 * `disabled`, `defaultDisabled`, `enabled`, `disabledLevels`, each a list Qwen
 * Code unions across scopes) and `general` (`outputStyle`, the output style
 * that reshapes how responses are written). Qwen Code strips `tools.workflowsEnabled`,
 * `tools.executionSandbox`, `tools.lspEnabled`, `security.allowPrivateNetworkHooks` and
 * `security.allowedInsecureVoiceBaseUrls` out of workspace settings, so generate
 * skips those five in project scope and announces a granting value in global
 * scope (any `executionSandbox` change counts). `tools.workflowNameOnly` is
 * written in both scopes, but a workspace may only turn it on, which the
 * project-scope note says. `security.allowedHttpHookUrls` (honored in a workspace only while no
 * higher scope sets it) and `security.folderTrust` (the initial trust decision
 * is made from user/system settings alone, before the workspace merge) are
 * written in both scopes, with a note in project scope and an announcement of
 * any global change. Every other key is honored in either scope, so a write that
 * changes what the file said is reported in either scope, naming what that key
 * decides there — the autonomy and containment
 * controls (`approvalMode`, `autoAccept`, `sandbox`, `sandboxImage`), the
 * registry controls (`disabled`, `visible`, `listDirectory`, `todoWrite`,
 * `codeModeOnly`, `freeform`, and `eager`, which
 * demotes an omitted tool to deferred rather than removing it, replacing rather
 * than merging with the list a higher scope set), the Auto Mode
 * classifier config, the skill kill-switches, and, because these groups are
 * loose objects, any key
 * rulesync does not model. Import flags a scope-dependent key only when it read
 * the project file, since that is the value a `--global` regenerate would
 * promote. It also
 * exposes `permissions.autoMode` (the Auto Mode classifier config:
 * `hints.{allow,softDeny,hardDeny}`, `environment`, `classifyAllShell` — see
 * https://qwenlm.github.io/qwen-code-docs/en/users/features/auto-mode/), which
 * likewise has no canonical category. Fields placed here are merged into the
 * matching `settings.json` group and emitted only for Qwen, while the shared
 * `permission` block continues to drive the `permissions.allow`/`ask`/`deny`
 * arrays. Kept `looseObject` (verbatim passthrough) so any current or future
 * `tools`/`security`/`skills`/`general`/`autoMode` key can be authored.
 *
 * @example
 * {
 *   "tools": { "approvalMode": "auto-edit" },
 *   "skills": { "disabled": ["pdf"], "disabledLevels": ["bundled"] },
 *   "general": { "outputStyle": "Concise" },
 *   "security": { "folderTrust": { "enabled": true } },
 *   "autoMode": { "hints": { "allow": ["Running tests"] }, "classifyAllShell": true }
 * }
 */
const QwencodePermissionsOverrideSchema = v.looseObject({
  permission: v.optional(ToolScopedPermissionSchema),
  tools: v.optional(v.looseObject({})),
  security: v.optional(v.looseObject({})),
  skills: v.optional(v.looseObject({})),
  general: v.optional(v.looseObject({})),
  autoMode: v.optional(v.looseObject({})),
});
export type QwencodePermissionsOverride = v.InferOutput<typeof QwencodePermissionsOverrideSchema>;

/**
 * Tool-scoped override block for IBM Bob. The canonical `bash` category drives
 * only the `execute_command` command lists of the `approval` block in
 * `~/.bob/settings/settings.json`; Bob's whole-group switches have no
 * per-pattern canonical counterpart, so they are authored here and written
 * only for Bob:
 *
 * - `approval.allowed_permissions`: the tool permission groups Bob
 *   auto-approves (`read`, `edit`, `execute`, `mcp`, `skill`, `todo`,
 *   `subtask`, `subagent`, `mode`);
 * - `approval.permissionOptions`: per-group options such as
 *   `{ "groupId": "read", "enableOutsideWorkspace": true }`;
 * - `autoApprove`: the top-level `autoApprove` settings, e.g.
 *   `{ "skills": true }`, merged over the existing object.
 *
 * An authored `approval` key replaces the one in the settings file, and the
 * `autoApprove` toggles are merged over the existing object; keys left out are
 * preserved as the user left them. Import lifts them back into this block.
 * Group IDs and `autoApprove` toggle names are not restricted to the
 * documented ones so a later Bob addition still round-trips; an undocumented
 * one is reported with a warning.
 *
 * @example
 * { "approval": { "allowed_permissions": ["read", "todo"] },
 *   "autoApprove": { "skills": true } }
 */
const BobPermissionsOverrideSchema = v.looseObject({
  permission: v.optional(ToolScopedPermissionSchema),
  approval: v.optional(
    v.strictObject({
      allowed_permissions: v.optional(v.array(v.string())),
      permissionOptions: v.optional(
        v.array(
          v.strictObject({
            groupId: v.string(),
            enableOutsideWorkspace: v.optional(v.boolean()),
          }),
        ),
      ),
    }),
  ),
  autoApprove: v.optional(v.record(v.string(), v.boolean())),
});
export type BobPermissionsOverride = v.InferOutput<typeof BobPermissionsOverrideSchema>;

/**
 * Tool-scoped override block for Tabnine CLI. The canonical `permission` block
 * drives only the `tools.allowed` / `tools.exclude` lists of
 * `.tabnine/agent/settings.json`; the other `tools.*` keys (`core`,
 * `enableCoaching`, `useRipgrep`, `shell.*`, `enableWebTools`, ...) and the
 * `general.defaultApprovalMode` switch have no canonical category, so they are
 * authored here, deep-merged into the settings file, and emitted only for
 * Tabnine. Import lifts the entries rulesync cannot map back onto a canonical
 * category into this block so a regenerate does not drop them. Kept
 * `looseObject` (verbatim passthrough). Both project and global scope are
 * supported.
 *
 * Only `tools` and `general` are written; any other key is ignored with a
 * warning. Within them, the paths Tabnine CLI runs as a command or sends its
 * traffic to — `tools.discoveryCommand`, `tools.callCommand`,
 * `tools.shell.pager`, `tools.sandbox.command`, `general.tabnineHost` and
 * `general.preferredEditor` — are refused with a warning rather than written,
 * so a fetched permissions file cannot point the CLI at an executable or a
 * server of its choosing; set those by hand in `settings.json`.
 *
 * @example
 * { "tools": { "core": ["read_file", "run_shell_command(git)"] },
 *   "general": { "defaultApprovalMode": "plan" } }
 */
const TabninePermissionsOverrideSchema = v.looseObject({
  permission: v.optional(ToolScopedPermissionSchema),
  tools: v.optional(v.looseObject({})),
  general: v.optional(v.looseObject({})),
});

/**
 * Tool-scoped override block for Reasonix. Reasonix has security axes orthogonal
 * to per-tool allow/ask/deny with no canonical category — the `[sandbox]`
 * enforcement table (`workspace_root`, `allow_write`, `forbid_read`, `bash`,
 * `network`) and plan-mode read-only trust lists under `[agent]`
 * (`plan_mode_read_only_commands`; its sibling `plan_mode_allowed_tools` left the config surface in v1.17.18, so it is lifted on import but stripped from `[agent]` whenever this override writes that table). Fields placed here
 * are merged into the matching `reasonix.toml` table and emitted only for
 * Reasonix, while the shared `permission` block continues to drive
 * `[permissions].allow`/`ask`/`deny`. Kept `looseObject` (verbatim passthrough).
 * The user-only `[sandbox]` keys (`allow_devices`, `egress_unlisted`,
 * `host_authorities`) are written only by `--global` generate: Reasonix replaces
 * a project value with the user's (`narrowSandbox` in `project_scope.go`).
 * Note: the whole `[sandbox]` table round-trips (minus the user-only keys of a
 * project file), but only the plan-mode keys are re-extracted from `[agent]` on
 * import — other `agent` keys authored here reach
 * `reasonix.toml` on generate but are not re-extracted back into the override.
 *
 * @example
 * { "sandbox": { "bash": "enforce", "network": false }, "agent": { "plan_mode_read_only_commands": ["gh pr diff"] } }
 * @example
 * { "allowDynamicBash": true, "rawAllow": ["Bash=pnpm test"] }
 * @example
 * { "mode": "deny" }
 * @example
 * { "tools": { "disabled": ["web_fetch"] }, "askOnExternalOrigin": true }
 */
const ReasonixPermissionsOverrideSchema = v.looseObject({
  permission: v.optional(ToolScopedPermissionSchema),
  sandbox: v.optional(v.looseObject({})),
  agent: v.optional(v.looseObject({})),
  // Verbatim `[permissions]` entries merged into allow/ask/deny on generate.
  // Exists for the first-class `Bash=<literal>` exact-command form (SPEC §3.7,
  // v1.18.0), which the canonical tool→pattern→action shape cannot express
  // (glob-style `Bash(...)` matches differently by design). It is the
  // pattern-level way to pre-authorize nested or indirect Bash — command and
  // process substitution, `eval`, `source`, `sh -c` and friends, which SPEC
  // §3.7 gates harder than a merely dynamic command line — in a headless
  // `reasonix run`. Entries are passed through untranslated, so any Reasonix
  // entry syntax is valid. The blanket alternative is `allowDynamicBash` below;
  // YOLO cannot be authored at all, being a run-time posture rather than config.
  rawAllow: v.optional(v.array(v.string())),
  rawAsk: v.optional(v.array(v.string())),
  rawDeny: v.optional(v.array(v.string())),
  // `[permissions] allow_dynamic_bash` (v1.19.0): the blanket opt-in that lets
  // an Allow fallback — Auto included — cover the nested and indirect Bash the
  // `rawAllow` entries above can only pre-authorize one exact literal at a
  // time. Explicit `ask` and `deny` rules keep precedence over it. Written into
  // the `[permissions]` table beside allow/ask/deny rather than into a table of
  // its own, so it is named here instead of riding along in a passthrough
  // object; enabling it is announced, as with the other keys that widen what a
  // shareable permissions file lets run without a human.
  // @see https://github.com/esengine/DeepSeek-Reasonix/blob/main-v2/docs/SPEC.md
  allowDynamicBash: v.optional(v.boolean()),
  // `[permissions] mode`: the fallback for a writer call no rule matches
  // (`ask`, the default, `allow` or `deny`). Reasonix honors it only in the user
  // config: a project `reasonix.toml` value is ignored as user-scope only
  // (`narrowPermissions` in `internal/contract/config/project_scope.go`), so it
  // is written only by `--global` generate.
  // @see https://github.com/esengine/DeepSeek-Reasonix/blob/main-v2/docs/SPEC.md
  mode: v.optional(v.picklist(["ask", "allow", "deny"])),
  // `[permissions] ask_on_external_origin` (v2.47.0): makes Auto and YOLO ask
  // before a call that repeats text a web page or tool result gave the task.
  // Off by default and user config only (`narrowPermissions` in
  // `project_scope.go`), so like `mode` it is written only by `--global`
  // generate.
  // @see https://github.com/esengine/DeepSeek-Reasonix/blob/studio-v2.47.1/docs/GUIDE.md
  askOnExternalOrigin: v.optional(v.boolean()),
  // `[tools] disabled` (v2.45.0): built-in, framework and MCP tools removed
  // from every request by name. A project file can only add to the user's
  // list, so the key only ever narrows. Only `disabled` is written; the rest
  // of the `[tools]` table is left as the file has it.
  // @see https://github.com/esengine/DeepSeek-Reasonix/blob/studio-v2.47.1/internal/contract/config/config.go
  tools: v.optional(
    v.strictObject({
      disabled: v.optional(v.array(v.string())),
    }),
  ),
});
export type ReasonixPermissionsOverride = v.InferOutput<typeof ReasonixPermissionsOverrideSchema>;

/**
 * Tool-scoped override block for Qoder. `outputStyle` is written to the
 * top-level `outputStyle` key of `.qoder/settings.json` (project) /
 * `~/.qoder/settings.json` (global): the name of the active output style, a
 * custom style from `.qoder/output-styles/` (see the `qoder.channel:
 * output-style` rule option) or a `plugin-name:style-name` reference. The
 * shared `permission` block continues to drive `permissions.allow`/`ask`/`deny`.
 *
 * The other documented settings with no canonical category are authored here
 * too and merged into the same file, key by key, over what the file already
 * holds: `general.defaultPermissionMode`, `tools.core` / `tools.exclude`, the
 * MCP approval and loading keys under `mcp` (`allowed`, `excluded`,
 * `enableAllProjectMcpServers`, `enabledProjectMcpServers`, `lazyLoad`),
 * `agents.overrides`, `security.disableYoloMode` (turns off the
 * `bypass_permissions` / YOLO mode; it only hardens, so it is not announced),
 * the top-level `agentsMdExcludes` and the top-level `autoMode` classifier
 * guidance (`allow` / `soft_deny` / `environment`).
 * Qoder reads `autoMode` from the user settings only, so it is written by
 * `--global` generate alone. Only the keys listed here are written; any other
 * key of these groups or of `autoMode` (`tools.shell.pager`,
 * `general.preferredEditor`, ...) is skipped with a warning. Each authored key
 * is laid over what the file holds; removing it from the override leaves the
 * previously written value in place.
 *
 * @see https://docs.qoder.com/cli/output-styles
 * @see https://docs.qoder.com/cli/settings-reference
 * @see https://docs.qoder.com/en/cli/permissions
 * @example
 * { "outputStyle": "concise-review" }
 * @example
 * { "mcp": { "enabledProjectMcpServers": ["playwright"], "lazyLoad": true },
 *   "tools": { "exclude": ["WebSearch"] },
 *   "autoMode": { "environment": ["This is a pnpm monorepo"] } }
 */
const QoderPermissionsOverrideSchema = v.looseObject({
  permission: v.optional(ToolScopedPermissionSchema),
  outputStyle: v.optional(v.pipe(v.string(), v.trim(), v.minLength(1))),
  general: v.optional(
    v.looseObject({
      // `default`, `accept_edits`, `plan`, `auto`, `bypass_permissions`,
      // `dont_ask` (cspell:disable-line) or one of their aliases (case-insensitive), so left a string.
      defaultPermissionMode: v.optional(v.pipe(v.string(), v.trim(), v.minLength(1))),
    }),
  ),
  tools: v.optional(
    v.looseObject({
      core: v.optional(v.array(v.string())),
      exclude: v.optional(v.array(v.string())),
    }),
  ),
  mcp: v.optional(
    v.looseObject({
      allowed: v.optional(v.array(v.string())),
      excluded: v.optional(v.array(v.string())),
      enableAllProjectMcpServers: v.optional(v.boolean()),
      enabledProjectMcpServers: v.optional(v.array(v.string())),
      lazyLoad: v.optional(v.boolean()),
    }),
  ),
  agents: v.optional(
    v.looseObject({
      overrides: v.optional(v.record(v.string(), v.looseObject({}))),
    }),
  ),
  security: v.optional(
    v.looseObject({
      disableYoloMode: v.optional(v.boolean()),
    }),
  ),
  autoMode: v.optional(
    v.looseObject({
      allow: v.optional(v.array(v.string())),
      soft_deny: v.optional(v.array(v.string())),
      environment: v.optional(v.array(v.string())),
    }),
  ),
  agentsMdExcludes: v.optional(v.array(v.string())),
});

/**
 * Tool-scoped override block for CodeBuddy Code. The shared `permission` block
 * continues to drive `permissions.allow`/`ask`/`deny` of
 * `.codebuddy/settings.json` (project) / `~/.codebuddy/settings.json` (global).
 *
 * The other documented settings with no canonical category are authored here
 * and merged into the same file, key by key, over what the file already
 * holds:
 *
 * - `autoReview` (`policy` replaces the built-in security policy of the `auto`
 *   permission mode, `extraPolicy` is appended to it) and the legacy
 *   `autoMode` rules (`environment` / `allow` / `soft_deny` / `hard_deny`).
 *   CodeBuddy reads both from the user and project-local settings only, never
 *   from the shared project file, so they are written by `--global` generate
 *   alone.
 * - `memory.parentDiscovery`: whether project instruction files
 *   (`CODEBUDDY.md` / `AGENTS.md`) are also discovered in parent directories.
 *
 * Only the keys listed here are written; any other key of these groups is
 * skipped with a warning. Removing a key from the override leaves the
 * previously written value in place.
 *
 * @see https://www.codebuddy.ai/docs/cli/settings
 * @see https://www.codebuddy.ai/docs/cli/memory
 * @example
 * { "autoReview": { "extraPolicy": "Allow dev namespace releases" },
 *   "memory": { "parentDiscovery": false } }
 */
const CodebuddyPermissionsOverrideSchema = v.looseObject({
  permission: v.optional(ToolScopedPermissionSchema),
  autoReview: v.optional(
    v.looseObject({
      policy: v.optional(v.string()),
      extraPolicy: v.optional(v.string()),
    }),
  ),
  autoMode: v.optional(
    v.looseObject({
      environment: v.optional(v.array(v.string())),
      allow: v.optional(v.array(v.string())),
      soft_deny: v.optional(v.array(v.string())),
      hard_deny: v.optional(v.array(v.string())),
    }),
  ),
  memory: v.optional(
    v.looseObject({
      parentDiscovery: v.optional(v.boolean()),
    }),
  ),
});

/**
 * One native Factory Droid permission rule. `match.prefix` positions are either
 * a single token or a non-empty list of alternative tokens.
 *
 * @see https://docs.factory.com/autonomy-and-safety/permission-rules
 */
const FactorydroidPermissionRuleSchema = v.looseObject({
  id: v.string(),
  decision: v.picklist(["allow", "ask", "block"]),
  // e.g. `["git", ["status", "diff", "log"]]`
  match: v.looseObject({
    prefix: v.optional(
      v.pipe(
        v.array(v.union([v.string(), v.pipe(v.array(v.string()), v.minLength(1))])),
        v.minLength(1),
      ),
    ),
  }),
  tests: v.optional(
    v.looseObject({
      match: v.optional(v.array(v.string())),
      noMatch: v.optional(v.array(v.string())),
    }),
  ),
  reason: v.optional(v.string()),
  enabled: v.optional(v.boolean()),
});

const FactorydroidPermissionRulesSchema = v.looseObject({
  version: v.number(),
  rules: v.array(FactorydroidPermissionRuleSchema),
});

/**
 * Tool-scoped override block for Factory Droid. Factory Droid's `settings.json`
 * exposes security controls with no canonical per-command allow/ask/deny slot —
 * `commandBlocklist` (a hard-block tier that can never be approved, distinct from
 * an approvable `deny`), `networkPolicy` (`allowedIps`), `sandbox`
 * (`enabled`/`mode`/`filesystem`/`network`), `mcpPolicy`,
 * `mcpAutonomyOverrides` (per-MCP-tool autonomy levels), `enableDroidShield`,
 * and autonomy settings (`sessionDefaultSettings`, `maxAutonomyLevel`,
 * `subagentAutonomyLevel`, `interactionMode`), and the native versioned
 * `permissionRules` (allow/ask/block). Fields placed here are merged
 * into `settings.json` and
 * emitted only for Factory Droid, while the shared `permission` block continues
 * to drive `commandAllowlist`/`commandDenylist`. Kept `looseObject` passthrough.
 *
 * @example
 * { "commandBlocklist": ["rm -rf /*"], "sandbox": { "enabled": true } }
 */
const FactorydroidPermissionsOverrideSchema = v.looseObject({
  permission: v.optional(ToolScopedPermissionSchema),
  commandBlocklist: v.optional(v.array(v.string())),
  // Skill names Droid must not load. https://docs.factory.com/droid-cli/settings
  disabledSkills: v.optional(v.array(v.string())),
  // Native versioned allow/ask/block command rules, written verbatim. Loose so
  // upstream rule fields pass through; Droid itself rejects unknown fields and
  // validates each rule's `tests` (`droid rules check`).
  // https://docs.factory.com/autonomy-and-safety/permission-rules
  permissionRules: v.optional(FactorydroidPermissionRulesSchema),
});

/**
 * Tool-scoped override block for Warp. Warp's `[agents.profiles]` table exposes
 * file-read/read-only autonomy keys with no canonical per-command allow/ask/deny
 * slot — `agent_mode_coding_permissions`
 * (`always_ask_before_reading` | `always_allow_reading` | `allow_reading_specific_files`),
 * `agent_mode_coding_file_read_allowlist` (a path array), and
 * `agent_mode_execute_readonly_commands` (a read-only auto-execution boolean).
 * Fields placed here are merged into `[agents.profiles]` of Warp's global
 * `settings.toml`, while the shared `permission` block continues to drive the
 * command regex arrays (legacy `agent_mode_command_execution_allowlist`/
 * `_denylist` plus the `default` execution profile's `command_allowlist`/
 * `command_denylist`). On migrated installs the `[agents.profiles]` keys are
 * inert; their execution-profile counterparts are authored via the nested
 * `execution_profile` block instead, which is merged into the `default` record
 * of `[agents.execution_profiles.<id>]`. Warp permissions are global-only.
 *
 * @example
 * {
 *   "agent_mode_coding_permissions": "always_allow_reading",
 *   "agent_mode_execute_readonly_commands": true,
 *   "execution_profile": { "read_files": "always_allow", "mcp_denylist": ["untrusted-server"] },
 *   "auto_approve_bypasses_command_denylist": false
 * }
 */
/**
 * Per-action autonomy value of Warp's execution profiles
 * (`FileActionPermission` in the Warp repository's
 * `app/src/ai/execution_profiles/config.rs`, serialized snake_case).
 */
const WarpFileActionPermissionSchema = v.picklist(["agent_decides", "always_allow", "always_ask"]);

/**
 * Permission keys of the `default` record in Warp's
 * `[agents.execution_profiles.<id>]` collection (the surface runtime
 * enforcement reads on migrated installs). Loose so forward-compat keys pass
 * through verbatim. The rulesync-owned `command_allowlist`/`command_denylist`
 * are driven by the shared `permission.bash` block and always win over values
 * placed here.
 *
 * @see https://github.com/warpdotdev/warp/blob/main/app/src/ai/execution_profiles/config.rs (`ExecutionProfileFile`)
 */
const WarpExecutionProfileOverrideSchema = v.looseObject({
  read_files: v.optional(WarpFileActionPermissionSchema),
  apply_code_diffs: v.optional(WarpFileActionPermissionSchema),
  execute_commands: v.optional(WarpFileActionPermissionSchema),
  mcp_permissions: v.optional(WarpFileActionPermissionSchema),
  write_to_pty: v.optional(v.picklist(["always_allow", "always_ask", "ask_on_first_write"])),
  ask_user_question: v.optional(v.picklist(["never", "ask_except_in_auto_approve", "always_ask"])),
  run_agents: v.optional(v.picklist(["never_allow", "always_allow", "always_ask"])),
  computer_use: v.optional(v.picklist(["never", "always_ask", "always_allow"])),
  directory_allowlist: v.optional(v.array(v.string())),
  mcp_allowlist: v.optional(v.array(v.string())),
  mcp_denylist: v.optional(v.array(v.string())),
});

/**
 * Whether auto-approve may run commands that match the command denylist
 * (Warp defaults to `true`). It is not an execution-profile field: it lives in
 * the sibling `[agents.warp_agent.other]` table of the same `settings.toml`,
 * shared by the Warp app and the Warp Agent CLI.
 *
 * @see https://docs.warp.dev/agents/cli/permissions-and-profiles/
 * @see https://github.com/warpdotdev/warp/blob/main/app/src/settings/ai.rs (`AutoApproveBypassesCommandDenylist`)
 */
const WarpAutoApproveBypassSchema = v.optional(v.boolean());

const WarpPermissionsOverrideSchema = v.looseObject({
  permission: v.optional(ToolScopedPermissionSchema),
  // @see https://docs.warp.dev/terminal/settings/all-settings/
  agent_mode_coding_permissions: v.optional(
    v.picklist([
      "always_ask_before_reading",
      "always_allow_reading",
      "allow_reading_specific_files",
    ]),
  ),
  agent_mode_coding_file_read_allowlist: v.optional(v.array(v.string())),
  agent_mode_execute_readonly_commands: v.optional(v.boolean()),
  // Merged into the `default` execution profile, not `[agents.profiles]` —
  // see the adapter for the collection-exists guard.
  execution_profile: v.optional(WarpExecutionProfileOverrideSchema),
  auto_approve_bypasses_command_denylist: WarpAutoApproveBypassSchema,
});

/**
 * Tool-scoped override block for the standalone Warp Agent CLI. The CLI reads
 * its permissions only from the reserved `default` record of
 * `[agents.execution_profiles.<id>]` in its own `settings.toml` (it never read
 * the app's legacy `[agents.profiles]` keys), so only the nested
 * `execution_profile` block is offered; it is merged into that record, and the
 * shared `permission.bash` block still drives `command_allowlist` /
 * `command_denylist`. `auto_approve_bypasses_command_denylist` is written to
 * the sibling `[agents.warp_agent.other]` table.
 *
 * @example
 * {
 *   "execution_profile": { "apply_code_diffs": "always_ask", "run_agents": "never_allow" },
 *   "auto_approve_bypasses_command_denylist": false
 * }
 *
 * @see https://docs.warp.dev/agents/cli/permissions-and-profiles/
 */
const WarpcliPermissionsOverrideSchema = v.looseObject({
  permission: v.optional(ToolScopedPermissionSchema),
  execution_profile: v.optional(WarpExecutionProfileOverrideSchema),
  auto_approve_bypasses_command_denylist: WarpAutoApproveBypassSchema,
});

/**
 * deepagents-cli's approval-mode knobs under `[startup]` in
 * `~/.deepagents/config.toml`. They gate what dcode does without asking, but
 * none of them is a per-command rule, so they are authored here rather than in
 * the canonical `permission` block. Loose so a key added upstream passes
 * through verbatim.
 *
 * `startup.recent` is deliberately absent: dcode rewrites it as the user
 * cycles approval modes, so committing it would publish one session's state.
 *
 * @see https://docs.langchain.com/oss/deepagents/code/configuration
 */
const DeepagentsStartupOverrideSchema = v.looseObject({
  mode: v.optional(v.picklist(["manual", "auto", "yolo"])),
  yolo_switcher: v.optional(v.boolean()),
  read_project_dotenv: v.optional(v.boolean()),
});

/**
 * deepagents-cli's Python extension gate under `[extensions]` in
 * `~/.deepagents/config.toml`. `discover_extensions` auto-loads `*.py` from the
 * user's `~/.deepagents/extensions/` and from the checked-out project's
 * `<root>/.deepagents/extensions/`, so these two keys decide whether
 * repository-authored Python is imported into the agent process at all —
 * the same class of knob as `[startup].mode`, and one that ships defaulting to
 * a prompt a user can accept. Loose so a key added upstream passes through
 * verbatim.
 *
 * `extensions.extra_paths` is deliberately absent: it names machine-local files
 * and directories, which do not belong in a committed
 * `.rulesync/permissions.jsonc`, and it only ever widens what loads.
 *
 * @see https://docs.langchain.com/oss/deepagents/code/configuration
 */
const DeepagentsExtensionsOverrideSchema = v.looseObject({
  enabled: v.optional(v.boolean()),
  trust: v.optional(v.picklist(["ask", "always", "never"])),
});

/**
 * The `[mcp]` table of `~/.deepagents/config.toml`, where dcode keeps its
 * per-server trust for the MCP servers a project's `.mcp.json` /
 * `.deepagents/.mcp.json` declares. dcode reads these lists from the user-level
 * file only — never from a project file — which is exactly why the global
 * permissions adapter is the place to author them.
 *
 * `disabled_project_servers` names project MCP servers dcode always rejects;
 * a rejection wins over any approval or trust. The sibling
 * `enabled_project_server_approvals` is the fingerprint-bound approval store
 * the interactive prompt fills in, and `enabled_project_servers` is a
 * deprecated flat allowlist dcode ignores, so neither has a key here.
 *
 * @see https://docs.langchain.com/oss/deepagents/code/configuration
 */
const DeepagentsMcpOverrideSchema = v.looseObject({
  disabled_project_servers: v.optional(v.array(v.string())),
});

/**
 * The `[shell].allow_list` array itself is rulesync-owned, driven by the
 * shared `permission.bash` block, so it has no key here.
 */
const DeepagentsPermissionsOverrideSchema = v.looseObject({
  permission: v.optional(ToolScopedPermissionSchema),
  startup: v.optional(DeepagentsStartupOverrideSchema),
  extensions: v.optional(DeepagentsExtensionsOverrideSchema),
  mcp: v.optional(DeepagentsMcpOverrideSchema),
});
export type DeepagentsPermissionsOverride = v.InferOutput<
  typeof DeepagentsPermissionsOverrideSchema
>;

/**
 * The actions Junie's allowlist accepts. Verified against the shipped Junie
 * CLI release `2383.10` (26.7.20): `AllowListDecision` contains exactly
 * `allow` and `ask`, and a `deny` value fails the whole-file parse — which
 * makes Junie discard and overwrite `allowlist.json` — so the schema rejects
 * it up front instead of emitting a file Junie destroys.
 */
const JunieAllowlistActionSchema = v.picklist(["allow", "ask"]);

/**
 * One Junie allowlist rule: a literal `prefix` or glob `pattern` plus the
 * action taken on match.
 */
const JunieAllowlistRuleSchema = v.looseObject({
  prefix: v.optional(v.string()),
  pattern: v.optional(v.string()),
  action: JunieAllowlistActionSchema,
});

/**
 * One Junie rule group (`AllowListRuleSet`): an optional per-group fallback
 * `default` plus its ordered `rules`.
 */
const JunieAllowlistRuleSetSchema = v.looseObject({
  default: v.optional(JunieAllowlistActionSchema),
  rules: v.optional(v.array(JunieAllowlistRuleSchema)),
});

/**
 * Tool-scoped override block for JetBrains Junie. Junie's `allowlist.json` has
 * top-level autonomy knobs and per-group settings with no canonical per-glob
 * slot: `allowReadonlyCommands` (a boolean auto-allowing read-only commands),
 * `defaultBehavior` (the fallback action applied when no rule matches),
 * `readSecretFile` (the secret-file rule group — canonical `read` is already
 * taken by `readOutsideProject`, so this group is authored whole), and
 * `ruleDefaults` (each canonical-mapped group's own fallback action). Fields
 * placed here are merged into `allowlist.json`, while the shared `permission`
 * block continues to drive the rule lists of the four canonical-mapped groups.
 *
 * @example
 * {
 *   "allowReadonlyCommands": true,
 *   "defaultBehavior": "ask",
 *   "readSecretFile": { "rules": [{ "pattern": "**\/.env", "action": "ask" }] },
 *   "ruleDefaults": { "executables": "ask" }
 * }
 */
const JuniePermissionsOverrideSchema = v.looseObject({
  permission: v.optional(ToolScopedPermissionSchema),
  allowReadonlyCommands: v.optional(v.boolean()),
  defaultBehavior: v.optional(JunieAllowlistActionSchema),
  readSecretFile: v.optional(JunieAllowlistRuleSetSchema),
  ruleDefaults: v.optional(
    v.looseObject({
      executables: v.optional(JunieAllowlistActionSchema),
      fileEditing: v.optional(JunieAllowlistActionSchema),
      mcpTools: v.optional(JunieAllowlistActionSchema),
      readOutsideProject: v.optional(JunieAllowlistActionSchema),
    }),
  ),
});

/**
 * Tool-scoped override block for Takt. Takt's `config.yaml` carries two
 * permission surfaces the canonical coarse-mode mapping can't express:
 * `step_permission_overrides` — a per-workflow-step map (`<step>` →
 * `readonly`/`edit`/`full`) that lives inside the active provider profile
 * alongside `default_permission_mode` and layers on top of it at that step; and
 * `provider_options` — a top-level, per-provider table of sandbox/network knobs
 * orthogonal to the permission mode (e.g. `codex.network_access`,
 * `claude.sandbox.allow_unsandboxed_commands`, `opencode.allowed_tools`). Fields
 * placed here are merged into `config.yaml` and emitted only for Takt, while the
 * shared `permission` block continues to drive `default_permission_mode`. Kept
 * `looseObject` (verbatim passthrough); Takt validates its own value sets (e.g.
 * `provider_options.<p>.base_url` must be loopback). Both project and global
 * scope are supported.
 *
 * Note: Takt's config loader hard-rejects unknown top-level keys, so only keys
 * Takt actually recognizes belong here. `required_permission_mode` is NOT one —
 * it is a per-step field of the workflow YAML (not `config.yaml`), so it is out
 * of scope for this override.
 *
 * @example
 * { "step_permission_overrides": { "ai_review": "readonly" }, "provider_options": { "codex": { "network_access": true } }, "allow_git_hooks": true }
 */
const TaktPermissionsOverrideSchema = v.looseObject({
  permission: v.optional(ToolScopedPermissionSchema),
  // @see https://github.com/nrslib/takt/blob/main/docs/configuration.md
  step_permission_overrides: v.optional(
    v.record(v.string(), v.picklist(["readonly", "edit", "full"])),
  ),
  provider_options: v.optional(v.looseObject({})),
  // Takt's default-deny "workflow security policies". Each admits one class of
  // user-supplied code a workflow may otherwise not run, so they are modelled
  // key by key rather than left to passthrough: a typo in one of these silently
  // leaves the capability denied.
  workflow_arpeggio: v.optional(
    v.object({
      custom_data_source_modules: v.optional(v.boolean()),
      custom_merge_inline_js: v.optional(v.boolean()),
      custom_merge_files: v.optional(v.boolean()),
    }),
  ),
  workflow_runtime_prepare: v.optional(v.object({ custom_scripts: v.optional(v.boolean()) })),
  workflow_command_gates: v.optional(v.object({ custom_scripts: v.optional(v.boolean()) })),
  workflow_system_commands: v.optional(v.object({ custom_scripts: v.optional(v.boolean()) })),
  workflow_machine_checks: v.optional(v.object({ custom_scripts: v.optional(v.boolean()) })),
  sync_conflict_resolver: v.optional(v.object({ auto_approve_tools: v.optional(v.boolean()) })),
  allow_git_hooks: v.optional(v.boolean()),
  allow_git_filters: v.optional(v.boolean()),
});

/**
 * Tool-scoped override block for Amp. It carries shapes the canonical
 * per-command allow/ask/deny model can't express. The shared `permission`
 * block drives `amp.tools.disable` and the rules of the generated
 * `rulesync-permissions.ts` plugin (Amp removed its declarative
 * `amp.permissions` setting on 2026-12-04, so tool use is controlled through a
 * plugin `tool.call` handler):
 * - `permissions` — extra rules in the legacy `amp.permissions` entry shape
 *   with non-`cmd` matchers (`path`/`url`/`query`/…), regex/array match values,
 *   or `reject` (+`message`). They are added to the plugin before the generated
 *   rules of the same action (the plugin is first-match-wins, and every
 *   `reject` precedes every `ask` and `allow`). `delegate` and `context`
 *   entries are still accepted (import lifts them from an old settings file)
 *   and handled fail-closed: `delegate` is enforced as `ask`, and `context` is
 *   dropped from a `reject`/`ask` rule (an `allow` rule is skipped instead).
 * - `mcpPermissions` — Amp's `amp.mcpPermissions` array (`{ matches, action }`),
 *   written only in global mode: Amp ignores it in workspace settings
 *   (https://ampcode.com/docs/cli/settings), so project mode skips it with a
 *   warning.
 * - `guardedFiles` / `dangerouslyAllowAll` — the deprecated
 *   `amp.guardedFiles.allowlist` / `amp.dangerouslyAllowAll` settings. Import
 *   still lifts them here so existing setups can migrate, but generate no
 *   longer writes them and warns instead.
 * Kept `looseObject` (verbatim passthrough).
 *
 * @example
 * { "permissions": [{ "tool": "Read", "action": "reject", "matches": { "path": "*.env" } }],
 *   "mcpPermissions": [{ "matches": { "command": "npx" }, "action": "allow" }] }
 */
const AmpPermissionsOverrideSchema = v.looseObject({
  permission: v.optional(ToolScopedPermissionSchema),
  // The legacy `amp.permissions` entry shape, enforced through the generated
  // plugin since Amp removed the setting (https://ampcode.com/docs/tools#permissions).
  permissions: v.optional(
    v.array(
      v.looseObject({
        tool: v.string(),
        action: v.picklist(["allow", "ask", "reject", "delegate"]),
        context: v.optional(v.picklist(["thread", "subagent"])),
      }),
    ),
  ),
  // @see https://ampcode.com/docs/cli/settings (amp.mcpPermissions)
  mcpPermissions: v.optional(v.array(v.looseObject({ action: v.picklist(["allow", "reject"]) }))),
  guardedFiles: v.optional(v.looseObject({ allowlist: v.optional(v.array(v.string())) })),
  dangerouslyAllowAll: v.optional(v.boolean()),
});

/**
 * Tool-scoped override block for Pi Coding Agent. Pi has no allow/ask/deny rule
 * surface: the only repository-syncable tool gate is `defaultTools`, the list of
 * built-in tools enabled at startup (added in v0.84.2). It is an enable-list
 * rather than a canonical allow/deny rule set, so it is authored here rather
 * than mapped onto `permission`, mirroring `KimiCodePermissionsOverrideSchema`'s
 * `tools.enabled` and `VibePermissionsOverrideSchema`'s `enabled_tools`.
 *
 * An empty array is meaningful upstream — it starts Pi with no built-in tools
 * while keeping extension and SDK custom tools — so it is emitted as written.
 * CLI flags (`--tools`, `--no-tools`, `--no-builtin-tools`, `--exclude-tools`)
 * outrank the setting, and a project array **replaces** the global one rather
 * than merging with it.
 *
 * `enforceDeny` is rulesync's own opt-in, never written to Pi's settings: when
 * `true`, the canonical `deny` rules are enforced by a generated Pi extension,
 * `rulesync-permissions.ts` in `.pi/extensions/` (project) or
 * `~/.pi/agent/extensions/` (global). `ask` rules are not enforced.
 *
 * @example
 * { "defaultTools": ["bash", "edit", "write"], "enforceDeny": true }
 * @see https://pi.dev/docs/latest/settings
 */
const PiPermissionsOverrideSchema = v.looseObject({
  permission: v.optional(ToolScopedPermissionSchema),
  defaultTools: v.optional(v.array(v.string())),
  // @see https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/extensions.md#tool_call
  enforceDeny: v.optional(v.boolean()),
});

/**
 * The Antigravity CLI's four documented `toolPermission` autonomy presets.
 * Exported so the import side of `antigravity-cli-permissions.ts` filters
 * against exactly the values the enum below accepts — an unrecognized value
 * carried in verbatim would fail validation of the *whole*
 * `.rulesync/permissions.jsonc`, not just that key.
 * @see https://antigravity.google/docs/cli/reference
 */
export const ANTIGRAVITY_CLI_TOOL_PERMISSIONS = [
  "request-review",
  "proceed-in-sandbox",
  "always-proceed",
  "strict",
] as const;

/**
 * The Antigravity CLI's three documented `artifactReviewPolicy` values. Shared
 * with the import filter for the same reason as
 * {@link ANTIGRAVITY_CLI_TOOL_PERMISSIONS}.
 * @see https://antigravity.google/docs/cli/settings
 */
export const ANTIGRAVITY_CLI_ARTIFACT_REVIEW_POLICIES = [
  "asks-for-review",
  "agent-decides",
  "always-proceed",
] as const;

/**
 * The baseline execution modes the CLI persists as `agentMode`. Shared with the
 * import filter for the same reason as {@link ANTIGRAVITY_CLI_TOOL_PERMISSIONS}.
 * `auto` (Preview) requires the terminal sandbox (`enableTerminalSandbox`), is
 * not offered to business or enterprise accounts, and falls back to `default`
 * when unavailable. Canonical `default` is stored by the CLI as `""` (the
 * translation lives in `antigravity-cli-permissions.ts`), and since CLI 1.5.7
 * an omitted `agentMode` starts in `auto` where available.
 * @see https://antigravity.google/docs/cli/modes
 */
export const ANTIGRAVITY_CLI_AGENT_MODES = ["default", "accept-edits", "plan", "auto"] as const;

/**
 * Tool-scoped override block for the Google Antigravity CLI. Antigravity's CLI
 * `settings.json` carries five global autonomy/sandbox knobs outside the
 * `permissions.allow/ask/deny` arrays rulesync manages: `toolPermission` (the
 * global autonomy preset — `request-review` (default) / `proceed-in-sandbox` /
 * `always-proceed` / `strict`), `enableTerminalSandbox` (a boolean confining
 * agent-run commands to OS containment), `artifactReviewPolicy` (whether the
 * agent's artifact changes are gated on a review prompt — `asks-for-review`
 * (default) / `agent-decides` / `always-proceed`) and `allowNonWorkspaceAccess`
 * (a boolean, off by default, letting the agent read or write files outside the
 * active workspace roots), and `agentMode` (the baseline execution mode a session
 * starts in — `default` / `accept-edits` / `plan` / `auto`). Antigravity applies
 * the allow/deny lists as per-rule exceptions to the preset at runtime, so rulesync only
 * authors these keys verbatim — no precedence modeling is needed on our side.
 * Fields placed here are merged onto the top level of
 * `~/.gemini/antigravity-cli/settings.json` (global-only) and emitted only for
 * the CLI. The Antigravity IDE exposes the same concepts through a GUI (no
 * documented JSON schema), so this override does NOT apply to `antigravity-ide`.
 * Verified against https://antigravity.google/docs/cli/reference,
 * https://antigravity.google/docs/cli/sandbox,
 * https://antigravity.google/docs/cli/settings and
 * https://antigravity.google/docs/cli/modes.
 *
 * @example
 * { "toolPermission": "strict", "enableTerminalSandbox": true }
 */
const AntigravityCliPermissionsOverrideSchema = v.looseObject({
  permission: v.optional(ToolScopedPermissionSchema),
  // @see https://antigravity.google/docs/cli/reference
  toolPermission: v.optional(v.picklist(ANTIGRAVITY_CLI_TOOL_PERMISSIONS)),
  enableTerminalSandbox: v.optional(v.boolean()),
  // @see https://antigravity.google/docs/cli/settings
  artifactReviewPolicy: v.optional(v.picklist(ANTIGRAVITY_CLI_ARTIFACT_REVIEW_POLICIES)),
  allowNonWorkspaceAccess: v.optional(v.boolean()),
  /**
   * The baseline execution mode the CLI starts a session in (Agent Mode), the
   * persisted form of the `/settings` panel's Agent Mode row. Only
   * `~/.gemini/antigravity-cli/settings.json` is read for it, which is why this
   * override stays global-only.
   * @see https://antigravity.google/docs/cli/modes
   */
  agentMode: v.optional(v.picklist(ANTIGRAVITY_CLI_AGENT_MODES)),
});

/**
 * Tool-scoped override block for AugmentCode. AugmentCode's `toolPermissions[]`
 * array supports "custom policy" entries the canonical allow/ask/deny model
 * cannot express: `permission.type` of `webhook-policy` / `script-policy`
 * (delegating the decision to a `webhookUrl` / `script`) and an `eventType` of
 * `tool-response` (a post-execution check rather than the default pre-execution
 * `tool-call`). These are authored here as verbatim `toolPermissions` entries
 * and prepended — ahead of the canonical-generated basic rules — into the shared
 * `.augment/settings.json`, so a webhook/script gate or tool-response check is
 * never shadowed by a regenerated allow/deny/ask entry under AugmentCode's
 * first-match-wins evaluation. The shared `permission` block continues to drive
 * the basic `allow` / `deny` / `ask-user` entries. Kept `looseObject` (verbatim
 * passthrough) so `shellInputRegex`, `eventType`, `webhookUrl`, `script`, and
 * any future policy field survive untouched. Both project and global scope are
 * supported.
 *
 * The same override also carries the two plugin-consumption keys Auggie reads
 * from `settings.json`: `recommendedMarketplaces` (`"owner/repo"` marketplaces
 * a workspace prompts its contributors to install; honored only in the
 * project's `.augment/settings.json`, and only by Auggie 0.x — 1.x no longer
 * reads it) and `enabledPlugins` (plugin ids of the
 * form `"plugin@marketplace"` mapped to on/off, deep-merged across the user,
 * project and local tiers).
 *
 * @see https://docs.augmentcode.com/cli/plugins
 *
 * @example
 * { "toolPermissions": [
 *     { "toolName": "github-api",
 *       "permission": { "type": "webhook-policy", "webhookUrl": "https://api.example.com/validate" } },
 *     { "toolName": "view", "eventType": "tool-response", "permission": { "type": "allow" } } ] }
 */
const AugmentcodePermissionsOverrideSchema = v.looseObject({
  permission: v.optional(ToolScopedPermissionSchema),
  // @see https://docs.augmentcode.com/cli/permissions
  toolPermissions: v.optional(
    v.array(
      v.looseObject({
        toolName: v.string(),
        eventType: v.optional(v.picklist(["tool-call", "tool-response"])),
        permission: v.looseObject({
          type: v.picklist(["allow", "deny", "ask-user", "webhook-policy", "script-policy"]),
        }),
      }),
    ),
  ),
  // @see https://docs.augmentcode.com/cli/plugins
  recommendedMarketplaces: v.optional(v.array(v.string())),
  enabledPlugins: v.optional(v.record(v.string(), v.boolean())),
});
export type AugmentcodePermissionsOverride = v.InferOutput<
  typeof AugmentcodePermissionsOverrideSchema
>;

/**
 * Kiro's local command sandbox settings (`sandbox.json`). The values are
 * checked because Kiro ignores a project file with an invalid one, which would
 * leave commands unconfined; keys Kiro may add later pass through.
 * @see https://kiro.dev/docs/sandbox/#keys
 */
export const KiroSandboxSchema = v.looseObject({
  enabled: v.optional(v.boolean()),
  networkAccess: v.optional(
    v.picklist(["DEFAULT_BLOCKED", "COMMON_DEPENDENCIES", "DEFAULT_ALLOWED"]),
  ),
  fsMode: v.optional(v.picklist(["allow", "block"])),
  mcpSandboxing: v.optional(v.boolean()),
});

export type KiroSandbox = v.InferOutput<typeof KiroSandboxSchema>;

/**
 * Tool-scoped override block for Kiro. Kiro's agent config (`.kiro/agents/<name>.json`)
 * exposes per-tool `toolsSettings` knobs with no canonical allow/ask/deny
 * category: the shell auto-trust flags `shell.autoAllowReadonly` /
 * `shell.denyByDefault`, the `aws` built-in tool's `allowedServices` /
 * `deniedServices` (+ `autoAllowReadonly`), and the `web_fetch` domain trust
 * arrays `trusted` / `blocked` (regex host patterns; documented for `web_fetch`
 * only — `web_search` has no such surface). Fields placed here are deep-merged
 * (per `toolsSettings` key, override wins at the leaf) into the shared agent
 * config, while the canonical `permission` block continues to drive
 * `shell.{allowed,denied}Commands`, `read`/`write`/`grep`/`glob` paths, and the
 * `web_fetch`/`web_search` `allowedTools` toggles. Kept `looseObject` at every
 * level (verbatim passthrough) so future Kiro `toolsSettings` fields survive.
 *
 * Kiro's MCP `autoApprove` / `disabledTools` lists are intentionally NOT modeled
 * here: they live in a SEPARATE file (`.kiro/settings/mcp.json`, under
 * `mcpServers.<name>`), not the agent config this permissions translator writes,
 * and reconciling them with the canonical `mcp__*` model is a distinct design
 * question left out of scope.
 *
 * `sandbox` is written to the separate `.kiro/settings/sandbox.json` by the
 * `kiro-cli` and `kiro-ide` targets.
 *
 * @example
 * { "toolsSettings": { "shell": { "autoAllowReadonly": true },
 *     "aws": { "allowedServices": ["s3"], "deniedServices": ["eks"] },
 *     "web_fetch": { "trusted": [".*github\\.com.*"] } },
 *   "sandbox": { "enabled": true, "networkAccess": "DEFAULT_BLOCKED" } }
 */
const KiroPermissionsOverrideSchema = v.looseObject({
  permission: v.optional(ToolScopedPermissionSchema),
  sandbox: v.optional(KiroSandboxSchema),
  toolsSettings: v.optional(
    v.looseObject({
      shell: v.optional(
        v.looseObject({
          autoAllowReadonly: v.optional(v.boolean()),
          denyByDefault: v.optional(v.boolean()),
        }),
      ),
      aws: v.optional(
        v.looseObject({
          allowedServices: v.optional(v.array(v.string())),
          deniedServices: v.optional(v.array(v.string())),
          autoAllowReadonly: v.optional(v.boolean()),
        }),
      ),
      web_fetch: v.optional(
        v.looseObject({
          trusted: v.optional(v.array(v.string())),
          blocked: v.optional(v.array(v.string())),
        }),
      ),
    }),
  ),
});

/**
 * Codex CLI's approval-workflow policy. Serialized as a kebab-case string in
 * `.codex/config.toml`. `on-failure` is a deprecated alias for `on-request`
 * that Codex still reads, so it stays accepted (generate warns) so existing
 * configs round-trip. `untrusted` was retired in Codex 0.149.0 and makes
 * Codex refuse to start; it stays in the enum only so an existing
 * `.rulesync/permissions.jsonc` still parses — generate warns and does not
 * write it, and import does not lift it. The granular table form
 * (`{ granular = { … } }`) is modeled separately in the override union.
 * @see https://learn.chatgpt.com/docs/config-file/config-reference
 * @see https://github.com/openai/codex/pull/39630
 */
const CodexApprovalPolicySchema = v.picklist(["untrusted", "on-request", "on-failure", "never"]);

/**
 * Codex CLI's classic sandbox mode. Serialized as a kebab-case string in
 * `.codex/config.toml`. Deprecated in favor of permission profiles
 * (`base_permission_profile`): Codex prioritizes these legacy sandbox keys
 * over permission profiles when both are present, so authoring one disables
 * the managed `[permissions.rulesync]` profile. Kept so existing configs
 * round-trip.
 * @see https://learn.chatgpt.com/docs/config-file/config-reference
 */
const CodexSandboxModeSchema = v.picklist(["read-only", "workspace-write", "danger-full-access"]);

// Largest value of Codex's `u32` config fields.
const CODEX_U32_MAX = 4_294_967_295;

// Largest value of Codex's `u16` config fields (`mcp_oauth_callback_port`).
const CODEX_U16_MAX = 65_535;

/**
 * Codex CLI's reviewer for approval requests. `guardian_subagent` is a legacy
 * value Codex still accepts for backward compatibility, so it is included so
 * existing configs round-trip through the rulesync model.
 * @see https://learn.chatgpt.com/docs/config-file/config-reference
 */
const CodexApprovalsReviewerSchema = v.picklist(["user", "auto_review", "guardian_subagent"]);

/**
 * Codex CLI's built-in permission profiles that the managed
 * `[permissions.rulesync]` profile may extend. Codex ships three built-in
 * profiles (`:read-only`, `:workspace`, `:danger-full-access`; the leading
 * colon is reserved for built-ins), but `extends` rejects
 * `:danger-full-access` at config load time, so only these two are valid
 * `extends` parents. The value list is exported so the Codex CLI translator
 * derives its import-side baseline check from the same source.
 * @see https://learn.chatgpt.com/docs/permissions
 */
export const CODEX_EXTENDABLE_BASELINE_PROFILES = [":read-only", ":workspace"] as const;

/**
 * The `codexcli.base_permission_profile` value for a managed profile without
 * `extends`. Codex starts such a profile from no access, so only the
 * `:minimal` platform paths and the listed rules apply. It is not a Codex
 * profile name (built-ins start with a colon).
 */
export const CODEX_NO_BASE_PERMISSION_PROFILE = "none";

/**
 * All accepted `codexcli.base_permission_profile` values. `:danger-full-access`
 * cannot be an `extends` parent, so selecting it makes rulesync emit
 * `default_permissions = ":danger-full-access"` directly and skip the managed
 * `[permissions.rulesync]` profile entirely (there is no sandbox for
 * filesystem/network rules to refine in that mode).
 */
const CODEX_BASE_PERMISSION_PROFILES = [
  ...CODEX_EXTENDABLE_BASELINE_PROFILES,
  ":danger-full-access",
  CODEX_NO_BASE_PERMISSION_PROFILE,
] as const;
const CodexBasePermissionProfileSchema = v.picklist(CODEX_BASE_PERMISSION_PROFILES);

/**
 * Codex CLI-scoped permission override.
 *
 * Codex CLI's permission surface is richer than the canonical allow/ask/deny
 * model: its approval workflow, classic sandbox system, and per-app tool gating
 * have no canonical category. Author them through a tool-scoped `codexcli`
 * override whose fields are written verbatim as top-level `.codex/config.toml`
 * keys (the override wins per key; existing sibling keys the user set directly
 * are preserved):
 * - `base_permission_profile` — the built-in baseline profile (`:read-only` |
 *   `:workspace` | `:danger-full-access`) or `none`. Unlike the other keys it is not a
 *   top-level config key: the extendable baselines are emitted as the managed
 *   `[permissions.rulesync]` profile's `extends` value, while
 *   `:danger-full-access` (which Codex rejects as an `extends` parent) is
 *   selected directly via `default_permissions` and skips the managed profile
 *   entirely — canonical filesystem/network rules are ignored in that mode.
 *   `none` leaves `extends` out, so the profile grants only `:minimal` read
 *   and the listed paths (no whole-disk read, no `.git` carve-out).
 *   Defaults to `:workspace` when unspecified.
 * - `approval_policy` — `on-request` (deprecated alias `on-failure`) |
 *   `never`, or a `{ granular = { … } }` table (kept verbatim; the granular
 *   schema has required fields that are brittle to model as typed keys).
 *   Defaults to `on-request` when neither the override nor the existing
 *   config sets it. `untrusted` (retired in Codex 0.149.0) is still parsed
 *   but skipped with a warning on generate, since Codex refuses to start on it.
 * - `sandbox_mode` — **deprecated.** `read-only` | `workspace-write` |
 *   `danger-full-access`, with the sibling `sandbox_workspace_write` table
 *   (`network_access`, `writable_roots`, …). Codex has superseded the classic
 *   sandbox system with permission profiles and prioritizes these legacy keys
 *   over profiles when both are present, so setting them disables the managed
 *   `[permissions.rulesync]` profile. Use `base_permission_profile` and the
 *   shared `permission` block instead. Still accepted so existing configs
 *   round-trip.
 * - `apps` — per-app tool gating (`apps.<id>.tools.<tool>.approval_mode` /
 *   `.enabled`, `apps.<id>.default_tools_approval_mode`).
 * - `approvals_reviewer` — the reviewer-approval surface (`user` | `auto_review`
 *   | `guardian_subagent`), or a table for the richer reviewer config.
 *   Defaults to `auto_review` when neither the override nor the existing
 *   config sets it.
 * - `auto_review` — the `[auto_review]` table that configures the reviewer
 *   `approvals_reviewer = "auto_review"` selects (`policy`, `extra_policy`,
 *   `timeout_ms`, …). A loose table, shallow-merged like `apps` / `tui`.
 * - `agents` — the `[agents]` table: multi-agent settings such as
 *   `max_concurrent_threads_per_session` and `default_subagent_model`, plus
 *   custom role tables. Shallow-merged like `apps` / `tui`.
 * - `skills` — the `[skills]` table, including the `[[skills.config]]` array
 *   that enables or disables one skill by `name` or absolute `path`.
 *   Shallow-merged, so an authored `config` array replaces the existing one.
 * - `project_doc_max_bytes` / `project_doc_fallback_filenames` — how much of
 *   `AGENTS.md` Codex reads, and which file names it tries when a directory
 *   has no `AGENTS.md`.
 * - `mcp_oauth_callback_port` / `mcp_oauth_callback_url` — the fixed port and
 *   base URL of the local MCP OAuth login callback.
 * - `git_write_rules` — whether the managed profile's `:workspace_roots` table
 *   emits the default `.git` carve-out (`".git/**" = "write"`). Codex's
 *   `:workspace` baseline makes `.git` read-only, which denies basic git
 *   workflows (commit/stage writes to `.git/index`, `.git/objects`, refs,
 *   logs; everyday commands like `git remote add` or `git push -u` write to
 *   `.git/config`), so the carve-out is emitted by default. Defaults to
 *   `true`; only an explicit `false` suppresses it. Like
 *   `base_permission_profile` it is consumed by the profile builder, not
 *   written as a top-level config key.
 * - `glob_scan_max_depth` — how many levels deep Codex looks for files that
 *   match a deny glob before it starts a sandboxed command, at least `1`.
 *   Written into the managed profile's `filesystem` table. Without it,
 *   rulesync writes `8` when a workspace-relative rule holds `**`.
 * - `network_enabled` — the managed profile's `network.enabled`. `true` lets
 *   sandboxed commands reach the network without a `webfetch` rule (generate
 *   and import warn about it), `false` keeps the network off even with
 *   `webfetch` allows. Unset, it follows the `webfetch` rules.
 * - `bash_canonical_matching` — when `true`, the `forbidden` (deny) and
 *   `prompt` (ask) rules generated from `permission.bash` into
 *   `.codex/rules/rulesync.rules` carry `canonical_matching = True`, so Codex
 *   compares their tokens after Unicode canonical case-insensitive folding (`rm` also
 *   matches `RM`). `allow` rules stay exact so the opt-in never widens what is
 *   auto-approved. Requires Codex 0.167.0 or later — an older Codex rejects the
 *   keyword and fails to load the rules file — so it defaults to `false`. Not
 *   written as a config key.
 *
 * The keys written to `config.toml` are an **allowlist**, not verbatim
 * passthrough: only `CODEXCLI_OVERRIDE_KEYS`
 * (`src/constants/codexcli-paths.ts` — `approval_policy`, `sandbox_mode`,
 * `sandbox_workspace_write`, `apps`, `approvals_reviewer`, `auto_review`,
 * `tui`, `tools`, `agents`, `skills`, `project_doc_max_bytes`,
 * `project_doc_fallback_filenames`, `mcp_oauth_callback_port`,
 * `mcp_oauth_callback_url`) are emitted, and
 * `computeCodexcliOverridePatch` skips anything else with a warning.
 * `base_permission_profile`, `git_write_rules`, `glob_scan_max_depth`,
 * `network_enabled` and `bash_canonical_matching` are consumed by the generators rather than written, as described above, and `permission` is the
 * tool-scoped canonical block, which `RulesyncPermissions.forTarget` strips out
 * of the override before it ever reaches the patch. The allowlist is what keeps
 * the override from clobbering a feature-owned key: `mcp_servers.*` per-MCP
 * gating is owned by the MCP feature (`codexcli-mcp.ts` already writes the
 * `mcp_servers` tables in the same `config.toml`), and `permissions` /
 * `default_permissions` are owned by the canonical model. The schema itself is
 * `looseObject` so an unmodeled key parses (and is then reported rather than
 * rejected outright); supporting a new top-level Codex config key means adding
 * it to `CODEXCLI_OVERRIDE_KEYS`.
 *
 * @see https://developers.openai.com/codex/config-reference
 * @see https://developers.openai.com/codex/permissions
 *
 * @example
 * { "approval_policy": "on-request", "sandbox_mode": "workspace-write",
 *   "sandbox_workspace_write": { "network_access": true } }
 */
const CodexcliPermissionsOverrideSchema = v.looseObject({
  permission: v.optional(ToolScopedPermissionSchema),
  base_permission_profile: v.optional(CodexBasePermissionProfileSchema),
  approval_policy: v.optional(v.union([CodexApprovalPolicySchema, v.looseObject({})])),
  /** @deprecated Superseded by `base_permission_profile` (permission profiles). */
  sandbox_mode: v.optional(CodexSandboxModeSchema),
  /** @deprecated Superseded by `base_permission_profile` (permission profiles). */
  sandbox_workspace_write: v.optional(v.looseObject({})),
  apps: v.optional(v.looseObject({})),
  approvals_reviewer: v.optional(v.union([CodexApprovalsReviewerSchema, v.looseObject({})])),
  /**
   * The `[auto_review]` table of `config.toml`, which configures the reviewer
   * that `approvals_reviewer = "auto_review"` (Rulesync's default) selects:
   * `policy` / `extra_policy` (text inserted into the reviewer prompt;
   * `extra_policy` only up to Codex 0.168.0),
   * `timeout_ms` (the review budget, Codex 0.165.0+; `0` waits without a
   * deadline), `circuit_break_action` (`default` | `strict`) and
   * `conversation_history_max_output_tokens` (a positive token cap). Codex
   * rejects the whole config file when one of these has the wrong type or is
   * out of range (`timeout_ms` is a `u32`, the token cap a `NonZeroUsize`), so
   * they are checked here; every other key passes through verbatim.
   * `extra_policy` and `experimental_policy_template` were removed in Codex
   * 0.169.0 (openai/codex PR #60646): newer Codex ignores them and warns at
   * startup (only `--strict-config` rejects them), so they are still accepted
   * and written for older Codex, and generate warns when they are authored.
   *
   * @see https://github.com/openai/codex/blob/rust-v0.169.0/codex-rs/config/src/config_toml.rs (`AutoReviewToml`)
   */
  auto_review: v.optional(
    v.looseObject({
      policy: v.optional(v.string()),
      extra_policy: v.optional(v.string()),
      timeout_ms: v.optional(
        v.pipe(v.number(), v.safeInteger(), v.minValue(0), v.maxValue(CODEX_U32_MAX)),
      ),
      circuit_break_action: v.optional(v.picklist(["default", "strict"])),
      conversation_history_max_output_tokens: v.optional(
        v.pipe(v.number(), v.safeInteger(), v.gtValue(0)),
      ),
    }),
  ),
  /**
   * The `[tui]` table of `config.toml` (e.g. `vim_mode_default`, `keymap.*`).
   * Not a permission surface, but like `apps` it is a top-level table with no
   * canonical category, and Codex adds keys to it faster than an explicit model
   * could track — so it is a loose passthrough written verbatim.
   *
   * @see https://developers.openai.com/codex/config-reference
   */
  tui: v.optional(v.looseObject({})),
  /**
   * The `[tools]` table of `config.toml` (e.g. `update_plan.enabled`, which
   * Codex 0.152.0+ needs to register the `update_plan` tool). Values are
   * written verbatim: Codex ignores unknown keys inside this table unless
   * strict config validation is on, and its JSON schema flags them.
   *
   * @see https://github.com/openai/codex/blob/main/codex-rs/config/src/config_toml.rs (`ToolsToml`)
   */
  tools: v.optional(v.looseObject({})),
  /**
   * The `[agents]` table of `config.toml`: the multi-agent settings (`enabled`,
   * `max_concurrent_threads_per_session` and its legacy alias `max_threads`,
   * `max_depth`, `default_subagent_model`, `default_subagent_reasoning_effort`,
   * `interrupt_message`) and the custom role tables (`[agents.<name>]` with
   * `description` / `config_file` / `nickname_candidates`) that sit beside
   * them. Codex rejects the whole file when a setting has the wrong type, when
   * a thread limit is `0`, or when both thread-limit spellings are set, so the
   * settings are checked here; every other key must be a role table, whose
   * known fields are checked and whose other fields pass through verbatim.
   *
   * @see https://github.com/openai/codex/blob/rust-v0.174.0/codex-rs/config/src/config_toml.rs (`AgentsToml`)
   */
  agents: v.optional(
    v.pipe(
      v.objectWithRest(
        {
          enabled: v.optional(v.boolean()),
          max_concurrent_threads_per_session: v.optional(
            v.pipe(v.number(), v.safeInteger(), v.gtValue(0)),
          ),
          max_threads: v.optional(v.pipe(v.number(), v.safeInteger(), v.gtValue(0))),
          max_depth: v.optional(v.pipe(v.number(), v.safeInteger())),
          default_subagent_model: v.optional(v.string()),
          default_subagent_reasoning_effort: v.optional(v.string()),
          interrupt_message: v.optional(v.boolean()),
          // A removed setting Codex still accepts as a no-op, so older configs import.
          job_max_runtime_seconds: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(0))),
        },
        // Codex reads every other key as a custom role table (`AgentRoleToml`).
        v.looseObject({
          description: v.optional(v.string()),
          config_file: v.optional(v.string()),
          nickname_candidates: v.optional(v.array(v.string())),
        }),
      ),
      v.check(
        (agents) =>
          agents.max_threads === undefined ||
          agents.max_concurrent_threads_per_session === undefined,
        "Set only one of agents.max_concurrent_threads_per_session and its legacy alias agents.max_threads",
      ),
    ),
  ),
  /**
   * The `[skills]` table of `config.toml`: `bundled.enabled`,
   * `include_instructions`, `max_context_tokens` (a positive token budget) and
   * the `[[skills.config]]` entries that enable or disable one skill by `name`
   * or by `path` (an absolute path to a `SKILL.md`). Codex rejects the whole
   * file when one of these has the wrong type, and every `[[skills.config]]`
   * entry needs `enabled`, so they are checked here.
   *
   * @see https://github.com/openai/codex/blob/rust-v0.174.0/codex-rs/config/src/skills_config.rs (`SkillsConfig`)
   */
  skills: v.optional(
    v.looseObject({
      bundled: v.optional(v.looseObject({ enabled: v.optional(v.boolean()) })),
      include_instructions: v.optional(v.boolean()),
      max_context_tokens: v.optional(v.pipe(v.number(), v.safeInteger(), v.gtValue(0))),
      config: v.optional(
        v.array(
          v.looseObject({
            path: v.optional(v.string()),
            name: v.optional(v.string()),
            enabled: v.boolean(),
          }),
        ),
      ),
    }),
  ),
  /**
   * The byte budget Codex reads from `AGENTS.md` files when it builds project
   * instructions (32 KiB by default; `0` disables project docs).
   */
  project_doc_max_bytes: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(0))),
  /** Extra file names Codex tries in a directory that has no `AGENTS.md`. */
  project_doc_fallback_filenames: v.optional(v.array(v.string())),
  /** A fixed port for the local MCP OAuth callback listener (a `u16`). */
  mcp_oauth_callback_port: v.optional(
    v.pipe(v.number(), v.safeInteger(), v.minValue(0), v.maxValue(CODEX_U16_MAX)),
  ),
  /** A base callback URL for MCP OAuth login, such as the ingress URL of a remote development machine. */
  mcp_oauth_callback_url: v.optional(
    v.pipe(
      v.string(),
      v.check(
        (value) => /^https?:\/\//i.test(value),
        "mcp_oauth_callback_url must be an http(s) URL",
      ),
    ),
  ),
  git_write_rules: v.optional(v.boolean()),
  glob_scan_max_depth: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(1))),
  network_enabled: v.optional(v.boolean()),
  bash_canonical_matching: v.optional(v.boolean()),
});

/**
 * Tool-scoped override block for Zed. These Zed `agent` keys sit outside the
 * canonical allow/ask/deny model that `agent.tool_permissions` implements, and
 * are authored here verbatim (global scope only — Zed reads no `agent` key from
 * a project `.zed/settings.json`):
 *
 * - `sandbox_permissions` — the OS-level agent sandbox, on by default since Zed
 *   1.14.2 for the `terminal` and `fetch` tools. Its defaults forbid network
 *   access, writing outside the project directories, and writing to `.git`, so a
 *   real setup usually needs to relax one of them (`network_hosts` with exact
 *   hostnames or leading `*.` wildcards, `allow_all_hosts`, `write_paths`,
 *   `allow_fs_write_all`, `allow_unsandboxed`). This is containment, not tool
 *   gating: no canonical category expresses it, so the block is written straight
 *   into `agent.sandbox_permissions`, mirroring the Kilo / Claude Code / Codex
 *   CLI `sandbox` passthrough precedent. Kept a bare `looseObject` rather than
 *   enumerating the keys, since upstream adds to them release over release.
 * - `profiles` — the tool-availability layer, a separate enforcement stage from
 *   `tool_permissions`: a tool absent from the active profile cannot be used no
 *   matter what the permission rules say. Per-profile keys are `name`, `tools`
 *   (per-tool booleans), `enable_all_context_servers`, `context_servers` and
 *   `default_model`. Like Kimi Code's `tools.enabled`/`disabled` block this is a
 *   verbatim passthrough — no canonicalization is attempted.
 * - `default_profile` — the profile id the agent starts in (Zed's default is
 *   `write`), so an authored profile can be selected rather than picked by hand
 *   in the IDE. Zed rewrites this key itself when the profile is switched in
 *   the agent panel.
 *
 * None of these surfaces can weaken a canonical deny, because
 * `agent.tool_permissions` is off-limits to this override: the translator
 * consumes only the keys above by name and rejects a `tool_permissions` key
 * with a warning.
 *
 * @see https://zed.dev/docs/ai/sandboxing
 * @see https://zed.dev/docs/ai/agent-profiles
 *
 * @example
 * { "sandbox_permissions": { "network_hosts": ["*.github.com"], "write_paths": ["/tmp"] },
 *   "profiles": { "review": { "name": "Review", "tools": { "terminal": false } } },
 *   "default_profile": "review" }
 */
const ZedPermissionsOverrideSchema = v.looseObject({
  permission: v.optional(ToolScopedPermissionSchema),
  // @see https://zed.dev/docs/ai/sandboxing
  sandbox_permissions: v.optional(v.looseObject({})),
  // @see https://zed.dev/docs/ai/agent-profiles
  profiles: v.optional(
    v.record(
      v.string(),
      v.looseObject({
        name: v.optional(v.string()),
        tools: v.optional(v.record(v.string(), v.boolean())),
        enable_all_context_servers: v.optional(v.boolean()),
        context_servers: v.optional(v.looseObject({})),
        default_model: v.optional(v.looseObject({})),
      }),
    ),
  ),
  // `AgentSettingsContent.default_profile` in Zed's `crates/settings_content/src/agent.rs`
  default_profile: v.optional(v.string()),
});

/**
 * Tool-scoped override block for Devin Local. `sandbox` is the sibling
 * top-level `config.json` block that governs the sandbox Devin runs commands
 * in: `allowed_domains` / `denied_domains` (proxy domain patterns, deny beating
 * allow), `network_mode` (`full`, the upstream default, allows every HTTP
 * method; `limited` only GET/HEAD/OPTIONS) and `excluded` (`allow` / `ask` /
 * `deny` lists of `Exec(...)` matchers deciding which commands run *outside* the
 * sandbox — `deny` pins them inside it). It constrains how
 * a permitted command runs rather than which commands are permitted, so it has
 * no canonical category and is authored here.
 *
 * Upstream lists `sandbox` as a **User Config Only** key, so it is emitted at
 * global scope only; at project scope it is dropped with a warning rather than
 * written into a file Devin would ignore.
 *
 * @example
 * { "sandbox": { "allowed_domains": ["github.com"], "network_mode": "limited" } }
 * The same override carries the repo-level plugin governance lists Devin reads
 * from a checkout's `.devin/config.json`: `requiredPlugins` (plugin sources
 * installed automatically), `optionalPlugins` (endorsed sources that carve an
 * exception out of a forbidden entry; never installed) and `forbiddenPlugins`
 * (plugin identities or `*` globs that may not load). A source is a string
 * (`"owner/repo"` or a git URL) or an object such as
 * `{ "source": "github", "repo": "owner/repo" }`. They are a repo governance
 * level, so they are emitted at project scope only.
 *
 * @example
 * { "sandbox": { "excluded": { "allow": ["Exec(git status *)"], "deny": ["Exec(git tag *)"] } } }
 * @example
 * { "forbiddenPlugins": ["*"], "optionalPlugins": ["acme/approved"] }
 *
 * `permission_mode` (CLI v3000.12.17+) is the mode new local sessions start in
 * (`normal`, the upstream default, `accept-edits`, `smart` or `dangerous`).
 * Like `sandbox` it is a **User Config Only** key, so it is emitted at global
 * scope only. It is never derived from the canonical rules.
 *
 * @example
 * { "permission_mode": "accept-edits" }
 * @see https://docs.devin.ai/cli/sandbox
 * @see https://docs.devin.ai/cli/reference/configuration/config-file
 * @see https://docs.devin.ai/cli/extensibility/plugins/overview
 */
const DevinPluginSourceListSchema = v.array(v.union([v.string(), v.looseObject({})]));
/**
 * Shapes of the Devin repo-level plugin governance lists, keyed by their
 * `.devin/config.json` name. Shared by the override schema and the import,
 * which drops a list that would not pass it.
 */
export const DEVIN_PLUGIN_GOVERNANCE_SCHEMAS = {
  requiredPlugins: DevinPluginSourceListSchema,
  optionalPlugins: DevinPluginSourceListSchema,
  forbiddenPlugins: v.array(v.string()),
} as const;
/**
 * Values Devin accepts for the user-config `permission_mode` key. Shared by the
 * override schema and the import, which drops a value that would not pass it.
 *
 * @see https://docs.devin.ai/cli/reference/configuration/config-file
 */
export const DevinPermissionModeSchema = v.picklist([
  "normal",
  "accept-edits",
  "smart",
  "dangerous",
]);
const DevinPermissionsOverrideSchema = v.looseObject({
  permission: v.optional(ToolScopedPermissionSchema),
  sandbox: v.optional(v.looseObject({})),
  requiredPlugins: v.optional(DEVIN_PLUGIN_GOVERNANCE_SCHEMAS.requiredPlugins),
  optionalPlugins: v.optional(DEVIN_PLUGIN_GOVERNANCE_SCHEMAS.optionalPlugins),
  forbiddenPlugins: v.optional(DEVIN_PLUGIN_GOVERNANCE_SCHEMAS.forbiddenPlugins),
  permission_mode: v.optional(DevinPermissionModeSchema),
});

/**
 * The values ZCode's `permission.mode` setting accepts (the default mode of a
 * new session; a per-session mode switch overrides it). `guarded` arrived in
 * ZCode 3.15.1. The runtime also accepts `auto`, but its `PermissionService`
 * denies every tool call in that mode ("reserved but not implemented yet"),
 * so it is not offered here.
 */
export const ZCODE_PERMISSION_MODES = ["plan", "build", "edit", "yolo", "guarded"] as const;
export type ZcodePermissionMode = (typeof ZCODE_PERMISSION_MODES)[number];

/**
 * Tool-scoped override block for ZCode: the canonical tool-scoped
 * `permission` block plus the scalar keys of the native `permission` block in
 * `.zcode/config.json` / `~/.zcode/cli/config.json` that have no canonical
 * category — `mode` (the default session mode, one of
 * {@link ZCODE_PERMISSION_MODES}), `autoApproveHighRisk` and
 * `allowMediumRiskInAuto`. A `mode` outside that list is skipped with a
 * warning on generate, so the schema only checks that it is a string.
 *
 * @example
 * { "mode": "edit", "autoApproveHighRisk": false }
 */
const ZcodePermissionsOverrideSchema = v.looseObject({
  permission: v.optional(ToolScopedPermissionSchema),
  mode: v.optional(v.string()),
  autoApproveHighRisk: v.optional(v.boolean()),
  allowMediumRiskInAuto: v.optional(v.boolean()),
});
export type ZcodePermissionsOverride = v.InferOutput<typeof ZcodePermissionsOverrideSchema>;

/**
 * Permissions configuration.
 * Keys are tool category names (e.g., "bash", "edit", "read", "webfetch").
 * Values are pattern-to-action mappings for that tool category.
 *
 * The optional tool keys below are tool-scoped overrides consumed only by their
 * respective translator (see the matching `*PermissionsOverrideSchema`); every
 * other tool reads the shared `permission` block and ignores them. The set of
 * keys is exactly `permissionsProcessorToolTargetTuple` mapped through
 * `PERMISSION_OVERRIDE_KEY_ALIASES` — a test asserts that, so this comment does
 * not enumerate them and go stale.
 *
 * Additionally, every permissions-capable tool accepts a canonical tool-scoped
 * `permission` block under its override key (`{toolname}.permission`, same
 * shape as the shared `permission` record). Its categories apply only to that
 * tool, merged over the shared block per category — see
 * `RulesyncPermissions.forTarget`. `kiro-cli`/`kiro-ide` alias to the `kiro`
 * key, `hermesagent` to `hermes`, `qodercn` to `qoder` and `rovo` to `rovodev`
 * (matching the shared output file or format each writes). OpenCode/Kilo/Vibe keep their existing tool-native `permission`
 * override semantics (handled by their translators, not the central merge).
 *
 * @example
 * {
 *   "bash": { "*": "ask", "git *": "allow", "rm *": "deny" },
 *   "edit": { "*": "deny", "src/**": "allow" }
 * }
 */
export const PermissionsConfigSchema = v.looseObject({
  permission: v.record(PermissionCategorySchema, PermissionRulesSchema),
  opencode: v.optional(OpencodePermissionsOverrideSchema),
  opencodev1: v.optional(OpencodePermissionsOverrideSchema),
  hermes: v.optional(HermesPermissionsOverrideSchema),
  cline: v.optional(ClinePermissionsOverrideSchema),
  kilo: v.optional(KiloPermissionsOverrideSchema),
  // MiMo Code keeps OpenCode's `permission` schema, so it shares its override shape.
  mimocode: v.optional(OpencodePermissionsOverrideSchema),
  claudecode: v.optional(ClaudecodePermissionsOverrideSchema),
  vibe: v.optional(VibePermissionsOverrideSchema),
  cursor: v.optional(CursorPermissionsOverrideSchema),
  deepagents: v.optional(DeepagentsPermissionsOverrideSchema),
  qwencode: v.optional(QwencodePermissionsOverrideSchema),
  reasonix: v.optional(ReasonixPermissionsOverrideSchema),
  factorydroid: v.optional(FactorydroidPermissionsOverrideSchema),
  warp: v.optional(WarpPermissionsOverrideSchema),
  warpcli: v.optional(WarpcliPermissionsOverrideSchema),
  junie: v.optional(JuniePermissionsOverrideSchema),
  tabnine: v.optional(TabninePermissionsOverrideSchema),
  bob: v.optional(BobPermissionsOverrideSchema),
  takt: v.optional(TaktPermissionsOverrideSchema),
  amp: v.optional(AmpPermissionsOverrideSchema),
  "antigravity-cli": v.optional(AntigravityCliPermissionsOverrideSchema),
  pi: v.optional(PiPermissionsOverrideSchema),
  augmentcode: v.optional(AugmentcodePermissionsOverrideSchema),
  kiro: v.optional(KiroPermissionsOverrideSchema),
  codexcli: v.optional(CodexcliPermissionsOverrideSchema),
  codewhale: v.optional(CodewhalePermissionsOverrideSchema),
  zed: v.optional(ZedPermissionsOverrideSchema),
  devin: v.optional(DevinPermissionsOverrideSchema),
  qoder: v.optional(QoderPermissionsOverrideSchema),
  copilotcli: v.optional(CopilotcliPermissionsOverrideSchema),
  grokbuild: v.optional(GrokbuildPermissionsOverrideSchema),
  // Tools without tool-specific override keys still accept the canonical
  // tool-scoped `permission` block (see ToolScopedPermissionSchema).
  "antigravity-ide": v.optional(CanonicalPermissionsOverrideSchema),
  continue: v.optional(CanonicalPermissionsOverrideSchema),
  fx: v.optional(CanonicalPermissionsOverrideSchema),
  copilot: v.optional(CopilotPermissionsOverrideSchema),
  codebuddy: v.optional(CodebuddyPermissionsOverrideSchema),
  commandcode: v.optional(CommandcodePermissionsOverrideSchema),
  lettacode: v.optional(CanonicalPermissionsOverrideSchema),
  crush: v.optional(CanonicalPermissionsOverrideSchema),
  gitlabduo: v.optional(GitlabduoPermissionsOverrideSchema),
  goose: v.optional(CanonicalPermissionsOverrideSchema),
  omp: v.optional(OmpPermissionsOverrideSchema),
  pool: v.optional(CanonicalPermissionsOverrideSchema),
  "kimi-code": v.optional(KimiCodePermissionsOverrideSchema),
  roo: v.optional(CanonicalPermissionsOverrideSchema),
  rovodev: v.optional(CanonicalPermissionsOverrideSchema),
  trae: v.optional(CanonicalPermissionsOverrideSchema),
  zoocode: v.optional(CanonicalPermissionsOverrideSchema),
  deepcode: v.optional(CanonicalPermissionsOverrideSchema),
  maki: v.optional(CanonicalPermissionsOverrideSchema),
  kimchi: v.optional(CanonicalPermissionsOverrideSchema),
  zcode: v.optional(ZcodePermissionsOverrideSchema),
});
export type PermissionsConfig = v.InferOutput<typeof PermissionsConfigSchema>;

/**
 * Full permissions file schema including optional $schema field.
 */
export const RulesyncPermissionsFileSchema = v.looseObject({
  $schema: v.optional(v.string()),
  ...PermissionsConfigSchema.entries,
});
