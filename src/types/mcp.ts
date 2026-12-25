import * as v from "../utils/valibot.js";

const EnvVarNameSchema = v.pipe(
  v.string(),
  v.check(
    (value) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(value),
    "envVars entries must be valid environment variable names",
  ),
);

/**
 * One `envVars` entry. A bare name reads the variable from Codex's own
 * environment; the object form names the environment to read it from, where
 * `source = "remote"` reads from the remote executor environment.
 * @see https://learn.chatgpt.com/docs/extend/mcp
 */
const EnvVarEntrySchema = v.union([
  EnvVarNameSchema,
  // Strict, unlike the loose objects elsewhere in this file: upstream's
  // `McpServerEnvVar` denies unknown fields, so one stray key here
  // makes Codex reject the whole `config.toml` — every MCP server with it, not
  // just this entry. Failing on the rulesync side names the offending file.
  v.strictObject({
    name: EnvVarNameSchema,
    source: v.optional(v.picklist(["local", "remote"])),
  }),
]);

/**
 * Whether a value is usable as `envVars`. Applied in both directions by the
 * codex adapter, so an entry read out of somebody's `config.toml` can never be
 * imported into a `.rulesync/mcp.jsonc` that the next generate would refuse to
 * parse.
 */
export function isEnvVarEntryArray(value: unknown): value is (string | { name: string })[] {
  return (
    Array.isArray(value) && value.every((entry) => v.safeParse(EnvVarEntrySchema, entry).success)
  );
}

/**
 * One `codexcliTools` entry, mirroring Codex's `McpServerToolConfig`. Loose,
 * because upstream's deserializer ignores keys it does not know, so a field
 * Codex adds later passes through. The two known fields are checked strictly:
 * an unknown `approval_mode` variant or a zero `output_token_limit` (a
 * `NonZeroUsize`) is a deserialization error that makes Codex reject the whole
 * `config.toml`, so it fails on the rulesync side instead.
 * @see https://github.com/openai/codex/blob/rust-v0.161.0/codex-rs/config/src/mcp_types.rs
 * @see https://learn.chatgpt.com/docs/config-file/config-reference
 */
const CodexcliMcpToolConfigSchema = v.looseObject({
  approval_mode: v.optional(v.picklist(["auto", "prompt", "writes", "approve"])),
  output_token_limit: v.optional(v.pipe(v.number(), v.safeInteger(), v.gtValue(0))),
});

/**
 * Whether a value is usable as one `codexcliTools` entry. Applied in both
 * directions by the codex adapter, like {@link isEnvVarEntryArray}.
 */
export function isCodexcliToolConfig(value: unknown): value is Record<string, unknown> {
  return v.safeParse(CodexcliMcpToolConfigSchema, value).success;
}

// Crush's `MCPChannelReply` (v0.97.0): Go decodes it into a typed struct, so
// a malformed value (a route that is not an object, or one without `tool`)
// would fail the whole crush.json load rather than just this server.
// https://github.com/charmbracelet/crush/blob/v0.98.1/internal/config/config.go
const CrushChannelReplyRouteSchema = v.looseObject({
  tool: v.string(),
  target_param: v.optional(v.string()),
  target_meta: v.optional(v.string()),
});
export const CrushChannelReplySchema = v.looseObject({
  user: v.optional(CrushChannelReplyRouteSchema),
  group: v.optional(CrushChannelReplyRouteSchema),
  message_param: v.optional(v.string()),
  suppress_tools: v.optional(v.array(v.string())),
});

export const McpServerSchema = v.looseObject({
  // `streamable-http` is the MCP spec's transport name and an accepted alias for
  // `http` (Claude Code), so configs copied from server docs work unchanged.
  // `ws` is Claude Code's WebSocket transport (same url/headers/timeout fields as http).
  type: v.optional(v.picklist(["local", "stdio", "sse", "http", "ws", "streamable-http"])),
  command: v.optional(v.union([v.string(), v.array(v.string())])),
  args: v.optional(v.array(v.string())),
  url: v.optional(v.string()),
  httpUrl: v.optional(v.string()),
  env: v.optional(v.record(v.string(), v.string())),
  // Codex CLI-specific: list of shell env var names that codex should pass
  // through from the user's environment to the MCP server process.
  // Distinct from `env` (a literal name→value map): `envVars` is a list of
  // variable NAMES whose values come from the user's shell at runtime.
  // Only honoured by the codex generator (renamed to `env_vars` in codex
  // TOML output, matching codex's native field name — see the
  // `enabledTools`→`enabled_tools` precedent in `codexcli-mcp.ts`).
  // Stripped by `RulesyncMcp.getMcpServers()` so it does not leak into
  // other tools' configs.
  envVars: v.optional(v.array(EnvVarEntrySchema)),
  // Codex CLI-specific: the id of the environment Codex starts (stdio) or
  // connects to (url) the server through — `local` by default, or a
  // registered executor id such as `remote`. Kept as a plain string because
  // the ids are user-registered. Written as `environment_id` in codex TOML
  // (Codex renamed it from `experimental_environment`, which it no longer
  // reads) and stripped by `RulesyncMcp.getMcpServers()`, like `envVars`.
  // https://learn.chatgpt.com/docs/extend/mcp
  experimentalEnvironment: v.optional(v.string()),
  // Codex CLI-specific: per-tool settings keyed by tool name, written as
  // Codex's `[mcp_servers.<name>.tools.<tool>]` tables. Namespaced because the
  // canonical `tools` is a string array, while Codex reads `tools` as this
  // table (see the collision rule on `enabledTools` below). Stripped by
  // `RulesyncMcp.getMcpServers()` so it does not leak into other tools'
  // configs, like `envVars`.
  // https://learn.chatgpt.com/docs/config-file/config-reference
  codexcliTools: v.optional(v.record(v.string(), CodexcliMcpToolConfigSchema)),
  disabled: v.optional(v.boolean()),
  networkTimeout: v.optional(v.number()),
  timeout: v.optional(v.number()),
  trust: v.optional(v.boolean()),
  cwd: v.optional(v.string()),
  transport: v.optional(v.picklist(["local", "stdio", "sse", "http", "ws", "streamable-http"])),
  alwaysAllow: v.optional(v.array(v.string())),
  tools: v.optional(v.array(v.string())),
  // Kiro authoring keys, translated by `kiro-mcp.ts` onto the fields Kiro reads
  // (`autoApprove` / `disabledTools`). https://kiro.dev/docs/mcp/configuration/
  kiroAutoApprove: v.optional(v.array(v.string())),
  // Prefer the canonical `disabledTools` below. `disabledTools` is the only
  // block list Kiro reads, so `kiroAutoBlock` is a redundant spelling of it with
  // no import counterpart: a Kiro config imported after a generate comes back as
  // canonical `disabledTools`, which then also reaches the other targets that
  // support it. Authoring `disabledTools` directly makes that scope explicit.
  kiroAutoBlock: v.optional(v.array(v.string())),
  // Muse Code-specific: `required` (Muse Code's default) aborts the whole run
  // when the server fails to start, `optional` makes Muse Code skip it with a
  // warning. Emitted as `mode` by `musecode-mcp.ts` and stripped by
  // `RulesyncMcp.getMcpServers()` so it does not leak into other tools' output,
  // like `envVars`. The two documented values are spelled out instead of being
  // kept a loose string (the `experimentalEnvironment` treatment): `mode` is what
  // decides abort-vs-skip, so a value Muse Code does not recognize is the one
  // case where naming the file that holds the typo beats passing it along.
  // https://dev.meta.ai/docs/muse-code/extending.md
  musecodeMode: v.optional(v.picklist(["required", "optional"])),
  // Rovo Dev-specific: decides whether this server's initialization-response
  // instructions join the agent's system prompt. A tri-state: absent or `true`
  // surfaces them, `false` suppresses them. Atlassian inverted this default on
  // 2026-09-02 — it used to be opt-in — so `false` is the value that carries a
  // trust decision and must survive both directions.
  // Written as `enable_instructions` by `rovodev-mcp.ts` and stripped by
  // `RulesyncMcp.getMcpServers()`, like `envVars` — and here the strip is the
  // point rather than tidiness: the key decides whether a third-party server's
  // text joins the model's prompt, so it must not reach a tool the author was
  // not writing about.
  // https://support.atlassian.com/rovo/docs/connect-to-an-mcp-server-in-rovo-dev-cli/
  rovodevEnableInstructions: v.optional(v.boolean()),
  // Crush-specific: the OAuth 2.1 flow Crush runs for an HTTP server
  // (`oauth`, `oauth_client_id`, `oauth_client_secret`, `oauth_callback_port`)
  // its `sessionless` marker for a server that issues no `Mcp-Session-Id`,
  // and its Claude Channels keys (`channel_enabled`, `channel_reply`, since
  // v0.97.0), which only matter for a server that implements channels.
  // Written under Crush's own names by `crush-mcp.ts` and
  // stripped by `RulesyncMcp.getMcpServers()`, like `envVars`: the client
  // secret in particular must not be copied into every other tool's config.
  // Namespaced because the canonical `oauth` key already carries Claude
  // Code's `{ clientId }` object, which Codex CLI reads.
  // https://github.com/charmbracelet/crush/blob/main/internal/config/config.go
  crushOauth: v.optional(v.boolean()),
  crushOauthClientId: v.optional(v.string()),
  crushOauthClientSecret: v.optional(v.string()),
  crushOauthCallbackPort: v.optional(v.pipe(v.number(), v.safeInteger())),
  crushSessionless: v.optional(v.boolean()),
  crushChannelEnabled: v.optional(v.boolean()),
  crushChannelReply: v.optional(CrushChannelReplySchema),
  // ZCode-specific: the per-server `oauth` ZCode runs for an http/sse server,
  // `{ type: "client_credentials", clientId, clientSecret, clientName?, scope? }`
  // or `{ type: "authorization_code", clientId?, clientSecret?, clientName?,
  // redirectPath?, scope? }` (read off the 3.14.3–3.16.2 runtime schema).
  // Written as `oauth` by `zcode-mcp.ts` and stripped by
  // `RulesyncMcp.getMcpServers()`, like the `crush*` OAuth keys: the client
  // secret must not be copied into every other tool's config, and the
  // canonical `oauth` key already carries Claude Code's `{ clientId }` object.
  // Any object is accepted here: `zcode-mcp.ts` drops one that names no ZCode
  // flow with a warning instead of failing the whole file.
  zcodeOauth: v.optional(v.looseObject({})),
  // Zero-specific: the per-server `oauth` block of `.zero/config.json`. Written
  // as `oauth` by `zero-mcp.ts` and stripped by `RulesyncMcp.getMcpServers()`,
  // like `zcodeOauth`, so it never reaches another tool's config.
  zeroOauth: v.optional(v.looseObject({})),
  // Factory Droid-specific: the per-server `oauth` overrides of
  // `.factory/mcp.json` (`scopes`, `resource`, `authorizationServerIssuer`,
  // `clientId`, `clientSecret`, `clientMetadataUrl`, `tokenEndpointAuthMethod`,
  // `callbackPort`). Written as `oauth` by `factorydroid-mcp.ts` and stripped by
  // `RulesyncMcp.getMcpServers()`, like `zeroOauth`: it may carry a client
  // secret, and its fields differ from Claude Code's canonical `oauth` shape.
  // https://docs.factory.com/harness/mcp
  factorydroidOauth: v.optional(v.looseObject({})),
  // DeepSeek Harness-specific: the per-server `oauth` object of a
  // `@deepseek-ai/dsh-mcp-client` Streamable HTTP row (`credentialKey`,
  // `clientId`, `scope`, `requestTimeoutMs`, `authorizationTimeoutMs`).
  // Written as `oauth` by `dsh-mcp.ts` and stripped by
  // `RulesyncMcp.getMcpServers()`, like `zcodeOauth`: the canonical `oauth`
  // key already carries Claude Code's `{ clientId }` object.
  // https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/mcp/mcp-client/README.md#oauth
  dshOauth: v.optional(v.looseObject({})),
  // Devin-specific: the OAuth client secret of a remote server. Written as
  // `oauthClientSecret` by `devin-mcp.ts` (never into a `devin-plugin` bundle,
  // which Devin rejects with a secret in it) and stripped by
  // `RulesyncMcp.getMcpServers()`, like `crushOauthClientSecret`. The other
  // OAuth settings live in the canonical `oauth` object.
  // https://docs.devin.ai/cli/extensibility/mcp/configuration
  devinOauthClientSecret: v.optional(v.string()),
  // GitHub Copilot CLI-specific: the OAuth fields of a remote server with no
  // canonical counterpart — `oauthPublicClient` (`false` for a confidential
  // client) and `oauthGrantType` (`"authorization_code"` or
  // `"client_credentials"`). Written under those names by `copilotcli-mcp.ts`
  // and stripped by `RulesyncMcp.getMcpServers()` together with the raw
  // spellings, like the `crush*` OAuth keys, so they never reach another
  // tool's config. Strict like those: a value of the wrong type, or a blank
  // grant type, rejects the source file. The blank check is a refinement rather
  // than `v.trim()`, so the generator, which parses servers through this
  // schema, writes the value as authored.
  // https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference
  copilotcliOauthPublicClient: v.optional(v.boolean()),
  copilotcliOauthGrantType: v.optional(
    v.pipe(
      v.string(),
      v.check((value) => value.trim() !== "", "copilotcliOauthGrantType must not be blank"),
    ),
  ),
  // GitHub Copilot CLI-specific: the OAuth callback path of a remote server
  // (`auth.redirectPath`, v1.0.129), handled like `copilotcliOauthGrantType`.
  // https://github.com/github/copilot-cli/blob/main/changelog.md
  copilotcliOauthRedirectPath: v.optional(
    v.pipe(
      v.string(),
      v.check((value) => value.trim() !== "", "copilotcliOauthRedirectPath must not be blank"),
    ),
  ),
  // GitHub Copilot CLI-specific: `oidc`, which enables OIDC token injection.
  // When `true`, Copilot CLI sends the token as a `Bearer` `Authorization`
  // header to a remote server, or fills in the
  // `GITHUB_COPILOT_OIDC_MCP_TOKEN` / `GITHUB_COPILOT_OIDC_MCP_TOKEN_<SUFFIX>`
  // variables a local server's `env` block references. Written as `oidc` by
  // `copilotcli-mcp.ts` and stripped by `RulesyncMcp.getMcpServers()` together
  // with the raw spelling, like `copilotcliOauthPublicClient`.
  // https://docs.github.com/en/copilot/reference/copilot-cli-reference/cli-command-reference
  copilotcliOidc: v.optional(v.boolean()),
  // Pool-specific: the per-server `allow` list of tool-name glob patterns Pool's
  // approval layer auto-approves (`deny` wins over it). Written as `allow` by
  // `pool-mcp.ts` and stripped by `RulesyncMcp.getMcpServers()`, like
  // `envVars`: the key is an approval decision only Pool reads, and a bare
  // `allow` would otherwise be copied verbatim into every other tool's config.
  // https://docs.poolside.ai/settings-file-reference
  poolAllow: v.optional(v.array(v.string())),
  headers: v.optional(v.record(v.string(), v.string())),
  /**
   * The canonical per-server tool allowlist.
   *
   * **Collision rule for adapters.** Several tools spell an allowlist natively
   * under a name that also exists here, so a single server entry can carry both
   * a canonical field and its native counterpart. What the *native* key means
   * decides the resolution — not which one was written first:
   *
   * - Native key is a redundant spelling of the same concept, and both lists are
   *   additive → **merge** them, so a config that already spells the field
   *   natively keeps working (`kiroAutoApprove`/`kiroAutoBlock` in
   *   `kiro-mcp.ts`).
   * - Native key is the same concept but rulesync owns the generated value, so
   *   keeping both would be ambiguous → the **canonical value wins** and the
   *   native one is dropped with a warning (`tools` in `copilotcli-mcp.ts`).
   * - Native key of the same name means something else entirely → **refuse the
   *   canonical value** rather than write a shape the tool misreads (`tools` in
   *   `codexcli-mcp.ts`, where Codex reads it as a per-tool approval table;
   *   that table is authored through the namespaced `codexcliTools` instead).
   */
  enabledTools: v.optional(v.array(v.string())),
  disabledTools: v.optional(v.array(v.string())),
});

const McpServersSchema = v.record(v.string(), McpServerSchema);
export type McpServers = v.InferOutput<typeof McpServersSchema>;
export type McpServer = v.InferOutput<typeof McpServerSchema>;

/**
 * Loose guard for `mcpServers` values from parsed JSON: a non-null plain object.
 * Excludes arrays (`typeof [] === "object"`). Tool MCP layers use this before structural transforms;
 * stricter validation may follow elsewhere.
 */
export function isMcpServers(value: unknown): value is McpServers {
  return (
    value !== undefined && value !== null && typeof value === "object" && !Array.isArray(value)
  );
}
