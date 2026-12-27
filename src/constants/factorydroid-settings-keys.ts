/**
 * The ID prefix of the `customModels` entries the models feature writes, which
 * tells them apart from the entries users add.
 */
export const FACTORYDROID_RULESYNC_MODEL_ID_PREFIX = "custom:rulesync/";

/**
 * Keys of Factory Droid's `settings.json` that rulesync reads and writes without
 * a canonical equivalent. They live here rather than beside the permissions
 * adapter so the settings reader in `src/utils/` can name the same list without
 * importing a feature.
 *
 * @see https://docs.factory.com/droid-cli/settings
 */
// Factory Droid-specific security keys that the `factorydroid` override authors
// and that round-trip back into it on import. `commandBlocklist` is the
// hard-block tier (distinct from an approvable canonical `deny`); the rest are
// autonomy/sandbox/network/MCP controls with no canonical slot. rulesync still
// fully owns `commandAllowlist`/`commandDenylist` via the shared block.
// `subagentAutonomyLevel` scopes the autonomy granted to spawned subagents and
// `mcpAutonomyOverrides` configures autonomy levels for individual MCP tools;
// both are Factory-specific autonomy controls with no canonical slot.
export const FACTORYDROID_OVERRIDE_KEYS = [
  "commandBlocklist",
  "networkPolicy",
  "sandbox",
  "mcpPolicy",
  "mcpAutonomyOverrides",
  // The URL-matched half of the same MCP autonomy pair: entries of
  // `{ urlPattern, defaultLevel }` that set the default risk level for remote
  // MCP servers. Carrying `mcpAutonomyOverrides` without it dropped one half of
  // a documented pair on import.
  // https://docs.factory.com/enterprise/hierarchical-settings-and-org-control
  "mcpAutonomyUrlOverrides",
  // Per-tool autonomy level required to run a built-in network tool without a
  // confirmation prompt — the built-in-tool sibling of `subagentAutonomyLevel`
  // and `mcpAutonomyOverrides`.
  // https://docs.factory.com/enterprise/hierarchical-settings-and-org-control
  "builtInToolAutonomyOverrides",
  "enableDroidShield",
  "sessionDefaultSettings",
  "maxAutonomyLevel",
  "subagentAutonomyLevel",
  "interactionMode",
  // Plugin bootstrap: Droid auto-registers these marketplaces and installs
  // these plugins on start — the upstream distribution path for the same
  // artifacts rulesync generates (commands, skills, droids, hooks, mcp).
  // https://docs.factory.com/harness/plugins
  "extraKnownMarketplaces",
  "enabledPlugins",
  // The strict counterparts of the two keys above: with `strictEnabledPlugins`
  // the `enabledPlugins` maps at this level and higher become the exhaustive
  // plugin allowlist, and `strictKnownMarketplaces` makes a higher-level
  // marketplace list the ceiling rather than a starting set.
  // https://docs.factory.com/enterprise/hierarchical-settings-and-org-control
  "strictEnabledPlugins",
  "strictKnownMarketplaces",
  // Hooks kill-switch. It is written "inside the `hooks` key of
  // `settings.json`", where Droid now reads it, not at the top level.
  // https://docs.factory.com/droid-cli/settings
  "hooksDisabled",
  // Restricts hook loading to org-managed hooks and hooks from org-enabled
  // plugins — the narrower sibling of `hooksDisabled`.
  // https://docs.factory.com/enterprise/hierarchical-settings-and-org-control
  "allowManagedHooksOnly",
  // Per-skill kill-switch: an array of skill names Droid must not load. Same
  // shape and settings file as `hooksDisabled`.
  // https://docs.factory.com/droid-cli/settings
  "disabledSkills",
  // Which models Droid may use and how a mission is allowed to run. Both are
  // organization-level controls with no canonical slot, so they round-trip
  // through the override like the other security keys above.
  // https://docs.factory.com/droid-cli/settings
  "modelPolicy",
  "missionPolicy",
  // Native versioned command policy (`{ version: 1, rules: [...] }` with
  // `allow` / `ask` / `block` decisions) that Factory recommends over the
  // deprecated command lists. It is org-gated and Droid-version dependent, so
  // rulesync does not synthesize it from the shared `permission` block; it is
  // authored and round-tripped verbatim through the override.
  // https://docs.factory.com/autonomy-and-safety/permission-rules
  "permissionRules",
] as const;
