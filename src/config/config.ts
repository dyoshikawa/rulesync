import { dirname, isAbsolute, join, resolve } from "node:path";

import {
  RULESYNC_CONFIG_RELATIVE_FILE_PATH,
  RULESYNC_RELATIVE_DIR_PATH,
} from "../constants/rulesync-paths.js";
import {
  ALL_FEATURES,
  Feature,
  FeatureOptions,
  Features,
  FlattenedCommandNaming,
  FlattenedCommandNamingSchema,
  GitignoreDestination,
  GitignoreDestinationSchema,
  isFeatureValueEnabled,
  PerFeatureConfig,
  PerTargetFeaturesValue,
  RulesyncFeatures,
  RulesyncFeaturesSchema,
} from "../types/features.js";
import { Language, LanguageSchema } from "../types/language.js";
import {
  resolveToolTargetAliasesInKeys,
  resolveToolTargetAliasesInList,
} from "../types/tool-target-aliases.js";
import {
  ALL_TOOL_TARGETS,
  PACKAGING_TOOL_TARGETS,
  isRulesyncConfigTargetsObject,
  RulesyncConfigTargets,
  RulesyncConfigTargetsSchema,
  RulesyncTargets,
  ToolTarget,
  ToolTargets,
} from "../types/tool-targets.js";
import { stripControlCharacters } from "../utils/control-characters.js";
import * as v from "../utils/valibot.js";
import { hasControlCharacters } from "../utils/validation.js";

/**
 * Key accepted alongside feature names in the per-feature object form of
 * `targets`. Exported so `rulesync doctor` treats the same key as valid.
 */
export const GITIGNORE_DESTINATION_KEY = "gitignoreDestination";

/**
 * One entry of the list form of `preserveUnownedSkills`: the name of a skill
 * directory (or, for a flattening target such as Takt, the stem of its
 * `<name>.md` file) directly under a target's skills directory. It is only
 * ever compared against names the sweep lists there, never joined onto a path,
 * but it is still held to a single, literal path segment so a typo such as
 * `"../skills"`, a glob such as `"lark-*"`, or a padded `" lark-doc"` is
 * reported instead of silently matching nothing. The Agent Skills name rule
 * (lowercase letters, digits and hyphens) is deliberately not applied: Rulesync
 * only warns about it, and the third-party skills this list protects need not
 * follow it.
 */
const PreservedSkillNameSchema = v.pipe(
  v.string(),
  v.minLength(1, "preserveUnownedSkills entries must be non-empty skill names"),
  v.check(
    (value) => value !== "." && value !== "..",
    'preserveUnownedSkills entries must not be "." or ".."',
  ),
  v.check(
    (value) => !value.includes("/") && !value.includes("\\"),
    "preserveUnownedSkills entries must be skill names, not paths",
  ),
  // Entries are matched literally, so a glob would silently protect nothing;
  // rejecting the metacharacters also keeps them free to mean globs later.
  v.check(
    (value) => !/[*?[\]{}]/.test(value),
    "preserveUnownedSkills entries must be exact skill names; glob patterns (*, ?, [], {}) are not supported",
  ),
  v.check(
    (value) => value.trim() === value,
    "preserveUnownedSkills entries must not have leading or trailing whitespace",
  ),
  v.check(
    (value) => !hasControlCharacters(value),
    "preserveUnownedSkills entries must not contain control characters",
  ),
);

/**
 * The skill names the list form of `preserveUnownedSkills` keeps, deduplicated
 * in their first-seen order; empty for the boolean form.
 */
function toPreservedSkillNames(value: boolean | string[] | undefined): string[] {
  return Array.isArray(value) ? [...new Set(value)] : [];
}

/**
 * A directory inside a declared source, such as `rulesPath`: relative, with no
 * `..` segment and no control characters, so it can only name a directory
 * inside the fetched repository or package.
 */
function sourceDirPathSchema(fieldName: string) {
  return v.pipe(
    v.string(),
    v.check((value) => !value.includes(".."), `${fieldName} must not contain ".."`),
    v.check((value) => !isAbsolute(value), `${fieldName} must not be absolute`),
    v.check(
      (value) => !hasControlCharacters(value),
      `${fieldName} must not contain control characters`,
    ),
  );
}

/**
 * Schema for a single source entry in the sources array.
 * Declares an external repository from which rules, skills, commands and
 * subagents can be fetched.
 */
export const SourceEntrySchema = v.pipe(
  v.object({
    source: v.pipe(v.string(), v.minLength(1, "source must be a non-empty string")),
    skills: v.optional(v.array(v.string())),
    rules: v.optional(v.array(v.string())),
    commands: v.optional(v.array(v.string())),
    subagents: v.optional(v.array(v.string())),
    transport: v.optional(v.picklist(["github", "git", "npm"])),
    ref: v.optional(
      v.pipe(
        v.string(),
        v.check((value) => !value.startsWith("-"), 'ref must not start with "-"'),
        v.check((value) => !hasControlCharacters(value), "ref must not contain control characters"),
      ),
    ),
    path: v.optional(
      v.pipe(
        v.string(),
        v.check((value) => !value.includes(".."), 'path must not contain ".."'),
        v.check((value) => !isAbsolute(value), "path must not be absolute"),
        v.check(
          (value) => !hasControlCharacters(value),
          "path must not contain control characters",
        ),
      ),
    ),
    rulesPath: v.optional(sourceDirPathSchema("rulesPath")),
    commandsPath: v.optional(sourceDirPathSchema("commandsPath")),
    subagentsPath: v.optional(sourceDirPathSchema("subagentsPath")),
    // npm-transport-only fields (EXPERIMENTAL). `registry` points at an
    // npm-compatible registry (npmjs.org, Artifactory, Nexus, Verdaccio, ...);
    // `tokenEnv` names the environment variable holding the registry token.
    registry: v.optional(
      v.pipe(
        v.string(),
        v.check(
          (value) => value.startsWith("https://") || value.startsWith("http://"),
          "registry must be an http(s) URL",
        ),
        v.check(
          (value) => !hasControlCharacters(value),
          "registry must not contain control characters",
        ),
      ),
    ),
    tokenEnv: v.optional(
      v.pipe(
        v.string(),
        v.check(
          (value) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(value),
          "tokenEnv must be a valid environment variable name",
        ),
      ),
    ),
    // gh-mode-only fields. Ignored by --mode rulesync. Defaults applied at the
    // gh install site (`agent` defaults to "github-copilot", `scope` to "project").
    agent: v.optional(
      v.picklist(["github-copilot", "claude-code", "cursor", "codex", "gemini", "antigravity"]),
    ),
    scope: v.optional(v.picklist(["project", "user"])),
  }),
  v.check(
    (entry) =>
      (entry.registry === undefined && entry.tokenEnv === undefined) || entry.transport === "npm",
    '"registry" and "tokenEnv" are only valid with transport "npm"',
  ),
);
export type SourceEntry = v.InferOutput<typeof SourceEntrySchema>;

/** The transport a source entry is fetched with; an entry that names none uses `github`. */
export function getSourceTransport(
  entry: Pick<SourceEntry, "transport">,
): NonNullable<SourceEntry["transport"]> {
  return entry.transport ?? "github";
}

const ConfigParamsSchema = v.object({
  outputRoots: v.union([
    v.array(v.string()),
    v.record(v.string(), v.union([v.string(), v.array(v.string())])),
  ]),
  targets: RulesyncConfigTargetsSchema,
  features: RulesyncFeaturesSchema,
  verbose: v.boolean(),
  delete: v.boolean(),
  // New non-experimental options
  global: v.optional(v.boolean()),
  silent: v.optional(v.boolean()),
  simulateCommands: v.optional(v.boolean()),
  simulateSubagents: v.optional(v.boolean()),
  simulateSkills: v.optional(v.boolean()),
  // Keep hook entries a third party wrote into a destination rulesync also
  // writes (`.claude/settings.json`, `.codex/hooks.json`, `.cursor/hooks.json`,
  // `.openbitfun/config/hooks.json`, `.openhands/hooks.json` (project and user level), `.qwen/settings.json`) instead of replacing the list. Off by default: with it on, rulesync records
  // what it generated in a `.rulesync-hooks-lock.json` beside the destination so
  // it can still retract its own hooks, and everything else is left alone.
  preserveUnownedHooks: v.optional(v.boolean()),
  // Fence the generated body of every root rule file (`AGENTS.md`,
  // `CLAUDE.md`, `~/.codex/AGENTS.md`, ...) between `<!-- Generated by
  // Rulesync -->` / `<!-- End of Rulesync -->` and keep whatever the file holds
  // outside the fence. Off by default, which keeps the whole file rulesync's.
  preserveUnmanagedRuleContent: v.optional(v.boolean()),
  // Keep skill directories rulesync did not generate this run when `delete` is
  // on, so an output root shared with other skill installers (`~/.claude/skills/`
  // in global mode) is not wiped. The `--delete` sweep still removes stale files
  // inside the skill directories this run generates. Off by default: rulesync
  // keeps no record of the skills it generated earlier, so with `true` a skill
  // removed from `.rulesync/skills/` is left behind as well. A list of skill
  // names keeps only those (compared case-insensitively) and lets the sweep
  // remove every other skill this run did not generate, so a skill removed
  // from `.rulesync/skills/` is still cleaned up.
  preserveUnownedSkills: v.optional(
    v.union(
      [v.boolean(), v.array(PreservedSkillNameSchema)],
      "preserveUnownedSkills must be true, false, or an array of skill names",
    ),
  ),
  // Keep MCP servers a host app wrote into the shared Codex CLI
  // `config.toml` (`[mcp_servers.<name>]` tables the sources do not declare)
  // instead of replacing the whole `mcp_servers` table; likewise for the
  // global Codebuff `~/.agents/mcp.json` and the global Copilot
  // `~/.copilot/mcp-config.json`. Declared servers still
  // win on a name clash. Off by default: rulesync keeps no record of the
  // servers it generated earlier, so with it on a server removed from
  // `.rulesync/mcp.jsonc` is left behind as well.
  preserveUnownedMcpServers: v.optional(v.boolean()),
  // Derive `agentsmd.subprojectPath` from each non-root rule's `globs`
  // (`["packages/api/**/*"]` → `packages/api`) so the rule is written as
  // `packages/api/AGENTS.md` by the targets that nest. Off by default: turning
  // it on moves existing `.agents/memories/*.md` outputs. An explicit
  // `agentsmd.subprojectPath` always wins; `"auto"` on a rule opts that rule in
  // regardless of this option and `""` opts it out. A rule this option cannot
  // derive a directory for keeps its default placement without a warning.
  deriveSubprojectPathFromGlobs: v.optional(v.boolean()),
  flattenedCommandNaming: v.optional(FlattenedCommandNamingSchema),
  /**
   * Response language the generated rules steer the AI toward. Config-file
   * only (no CLI flag): it is a property of the project, not of one run.
   * Absent means "say nothing about language", which is why `en` is a real
   * value rather than the default.
   */
  language: v.optional(LanguageSchema),
  gitignoreTargetsOnly: v.optional(v.boolean()),
  gitignoreDestination: v.optional(GitignoreDestinationSchema),
  dryRun: v.optional(v.boolean()),
  check: v.optional(v.boolean()),
  // Deprecated: parent-of-`.rulesync/` shorthand kept for backward
  // compatibility. Expanded to `inputRoots: [join(inputRoot, ".rulesync")]`
  // (see `normalizeInputRoots`). Prefer the plural `inputRoots` field and
  // point it directly at your source tree(s).
  inputRoot: v.optional(v.string()),
  // Ordered list of rulesync source-tree directories (e.g. `.rulesync`,
  // `.rulesync.local`). Each entry is a source tree itself — the directory
  // that directly contains `rules/`, `skills/`, `mcp.jsonc`, etc. No
  // implicit `.rulesync/` join is applied. The first root is required; later
  // roots are optional overlays and may be absent. Later entries override
  // earlier ones when the same relative source path appears in more than one
  // root.
  //
  // The two fields are rejected together inside a single file via
  // `assertInputRootFieldsExclusive` (called from `loadConfigFromFile`). A
  // base file with `inputRoot` and a local file with `inputRoots` (or vice
  // versa) merge into a state where `inputRoots` wins, so no cross-file
  // error is raised.
  inputRoots: v.optional(
    v.pipe(v.array(v.string()), v.minLength(1, "inputRoots must be non-empty")),
  ),
  // Declarative rule, skill, command and subagent sources
  sources: v.optional(v.array(SourceEntrySchema)),
});
// We override the inferred `targets` / `features` types with the hand-written
// unions so that callers can supply a partial per-target / per-feature object
// literal without TS demanding every key be present. At runtime the
// schema still accepts the same shapes — `v.record` allows missing keys —
// but the inferred TS type is non-partial.
//
// `targets` and `features` are made optional here because the two fields are
// mutually-exclusive when either is in object form (see
// `assertTargetsFeaturesExclusive`): callers that set one in object form must
// leave the other undefined, so both fields must be representable as absent
// at the type level.
//
// Note: we could have expressed the mutual-exclusivity at the type level via
// a discriminated union, but that would ripple into every `ConfigParams`
// consumer (CLI option types, resolver internals, tests) and complicate
// merge-style code paths in `ConfigResolver` that treat `targets`/`features`
// uniformly. Instead we keep the uniform optional shape and enforce the
// invariant at runtime via `assertTargetsFeaturesExclusive` +
// `assertTargetsOrFeaturesProvided`. Programmatic callers constructing
// `Config` directly must respect these invariants.
type InferredConfigParams = v.InferOutput<typeof ConfigParamsSchema>;
export type OutputRoots = string[] | Partial<Record<ToolTarget, string | string[]>>;
/**
 * Rewrite deprecated target aliases (`grokcli` → `grokbuild`) wherever a
 * configuration names a target: the array and object forms of `targets`, the
 * object form of `outputRoots`, and `retireTargets`. Array-form `targets` in a
 * configuration file is already rewritten by its schema; the CLI flags and
 * the programmatic API reach here unparsed.
 */
export function resolveConfigTargetAliases<
  T extends {
    targets?: RulesyncConfigTargets;
    outputRoots?: OutputRoots;
    retireTargets?: ToolTarget[];
  },
>(params: T): T {
  const { targets, outputRoots, retireTargets } = params;
  const resolved: T = { ...params };
  if (targets !== undefined) {
    resolved.targets = Array.isArray(targets)
      ? resolveToolTargetAliasesInList({ names: targets })
      : resolveToolTargetAliasesInKeys({ record: targets, label: "'targets'" });
  }
  if (outputRoots !== undefined && !Array.isArray(outputRoots)) {
    resolved.outputRoots = resolveToolTargetAliasesInKeys({
      record: outputRoots,
      label: "'outputRoots'",
    });
  }
  if (retireTargets !== undefined) {
    resolved.retireTargets = resolveToolTargetAliasesInList({ names: retireTargets });
  }
  return resolved;
}

export type ConfigParams = Omit<InferredConfigParams, "targets" | "features"> & {
  outputRoots: OutputRoots;
  targets?: RulesyncConfigTargets;
  features?: RulesyncFeatures;
  configFileTargets?: ToolTarget[];
  // Targets the project has dropped, or kept targets it no longer generates
  // `retireFeatures` for: `generate` removes those features' outputs they
  // would otherwise own, using the same managed-output listing as `--delete`.
  // Explicit on purpose — a target merely left out of `targets` is never
  // swept. A one-shot action, so it is a CLI flag (`--retire-targets`) and
  // stays out of `ConfigParamsSchema`: kept in `rulesync.jsonc` it would delete
  // whatever the user later puts at those paths by hand, on every run.
  retireTargets?: ToolTarget[];
  // The features whose outputs `retireTargets` removes (the CLI `--features`
  // of a retiring run). Defaults to the run's features.
  retireFeatures?: RulesyncFeatures;
  // The `targets` / `features` selection exactly as the configuration file
  // declares it, before any CLI override. Set by `ConfigResolver`; lets a
  // `--targets`/`--features` run ask which features a target has in a full run.
  configFileSelection?: { targets: RulesyncConfigTargets; features?: RulesyncFeatures };
  // Whether `targets` / `features` are the built-in defaults because neither
  // the command line nor the configuration file set them. Set by
  // `ConfigResolver`; a default is nothing the user named, which
  // `Config.isNamedTarget` and `Config.isNamedRequest` need to know.
  defaultedSelection?: { targets: boolean; features: boolean };
  // Absolute path of the configuration file this config was loaded from. Set
  // by `ConfigResolver`; it is process state rather than a user-settable
  // option, so it deliberately stays out of `ConfigParamsSchema` (and thus out
  // of the `rulesync.jsonc` schema).
  configFilePath?: string;
  // The `global` value of the configuration file, whatever the run itself uses.
  // Set by `ConfigResolver`; tells a directory of global sources from a project
  // where only this run is global.
  configFileGlobal?: boolean;
};

const PartialConfigParamsSchema = v.partial(ConfigParamsSchema);
type InferredPartialConfigParams = v.InferOutput<typeof PartialConfigParamsSchema>;
export type PartialConfigParams = Omit<InferredPartialConfigParams, "targets" | "features"> & {
  outputRoots?: OutputRoots;
  targets?: RulesyncConfigTargets;
  features?: RulesyncFeatures;
};

// Schema for config file that includes $schema property for editor support.
export const ConfigFileSchema = v.object({
  $schema: v.optional(v.string()),
  ...v.partial(ConfigParamsSchema).entries,
});
type InferredConfigFile = v.InferOutput<typeof ConfigFileSchema>;
export type ConfigFile = Omit<InferredConfigFile, "targets" | "features"> & {
  outputRoots?: OutputRoots;
  targets?: RulesyncConfigTargets;
  features?: RulesyncFeatures;
};

const RequiredConfigParamsSchema = v.required(ConfigParamsSchema);
type InferredRequiredConfigParams = v.InferOutput<typeof RequiredConfigParamsSchema>;
export type RequiredConfigParams = Omit<InferredRequiredConfigParams, "targets" | "features"> & {
  outputRoots: OutputRoots;
  targets?: RulesyncConfigTargets;
  features?: RulesyncFeatures;
};

/**
 * Normalizes the configuration file location to an absolute path.
 *
 * `ConfigResolver` always supplies the path it actually loaded; the fallback
 * only covers direct programmatic construction. `anchorDir` is the directory
 * the config file lives next to — for the default `.rulesync/` layout this
 * is the parent of the primary source tree.
 */
function normalizeConfigFilePath({
  configFilePath,
  anchorDir,
}: {
  configFilePath: string | undefined;
  anchorDir: string;
}): string {
  if (configFilePath === undefined) {
    return join(anchorDir, RULESYNC_CONFIG_RELATIVE_FILE_PATH);
  }

  return isAbsolute(configFilePath) ? configFilePath : resolve(configFilePath);
}

/**
 * Expands one input-root shape to its source-tree entries, unresolved:
 * `inputRoots` when non-empty, else `inputRoot` joined with `.rulesync`, else
 * `cwd` joined with `.rulesync`. This is the one place `.rulesync` is appended
 * by convention, shared by `Config` and `ConfigResolver`.
 */
export function expandInputRootSource({
  inputRoot,
  inputRoots,
  cwd,
}: {
  inputRoot: string | undefined;
  inputRoots: readonly string[] | undefined;
  cwd: string;
}): readonly string[] {
  if (inputRoots !== undefined && inputRoots.length > 0) {
    return inputRoots;
  }
  if (inputRoot !== undefined) {
    return [join(inputRoot, RULESYNC_RELATIVE_DIR_PATH)];
  }
  return [join(cwd, RULESYNC_RELATIVE_DIR_PATH)];
}

/**
 * Resolves any accepted input-root shape (`inputRoot`, `inputRoots`, or
 * neither) to the canonical non-empty tuple of absolute paths that
 * `Config` stores. Relative entries are resolved against the current
 * working directory at call time.
 *
 * Semantics (post-refactor):
 * - Each entry in `inputRoots` is a rulesync **source tree** (the directory
 *   that directly holds `rules/`, `skills/`, `mcp.jsonc`, etc.). No implicit
 *   `.rulesync/` join is applied.
 * - The legacy singular `inputRoot` is a shorthand for "parent of the
 *   default `.rulesync/` source tree", and is expanded to
 *   `[join(inputRoot, ".rulesync")]` before hitting any consumer (see
 *   `expandInputRootSource`).
 * - The "nothing configured" default expands to `[join(cwd, ".rulesync")]`
 *   so existing projects with a single `.rulesync/` tree keep working
 *   unchanged.
 *
 * Callers must have already run `assertInputRootFieldsExclusive`.
 */
function normalizeInputRoots({
  inputRoot,
  inputRoots,
}: {
  inputRoot?: string;
  inputRoots?: string[];
}): [string, ...string[]] {
  const source = expandInputRootSource({ inputRoot, inputRoots, cwd: process.cwd() });

  const resolved = source.map((entry) => (isAbsolute(entry) ? entry : resolve(entry)));

  // Non-emptiness is guaranteed above: either `inputRoots.length > 0`, the
  // `[inputRoot]`-derived singleton branch, or the `cwd`-derived fallback.
  return [resolved[0]!, ...resolved.slice(1)];
}

/**
 * Conflicting target pairs that cannot be used together.
 * Exported so `rulesync doctor` can report the same conflicts as diagnostics
 * without duplicating the list.
 */
export const CONFLICTING_TARGET_PAIRS: Array<[string, string]> = [
  ["augmentcode", "augmentcode-legacy"],
  ["claudecode", "claudecode-legacy"],
  // OpenCode 2.x and 1.x write the same files in incompatible shapes.
  ["opencode", "opencodev1"],
];

/**
 * Legacy targets that should NOT be included in wildcard (*) expansion.
 * These targets must be explicitly specified. `opencodev1` writes the same
 * files as `opencode`, so expanding both would let one overwrite the other.
 */
const LEGACY_TARGETS = ["augmentcode-legacy", "claudecode-legacy", "opencodev1"] as const;

/**
 * Targets that should NOT be included in wildcard (*) expansion because they
 * write a committed tree into a generically named project directory rather
 * than into a tool's own config folder. `warpfactory` writes a Warp Factories
 * definition into `factory/`, which Warp's cloud reads from the repository
 * (so it is not gitignored either); enabling it for every `*` user would
 * create that folder in projects that have no factory, or write into a
 * `factory/` directory that holds something else. These must be requested
 * explicitly.
 */
const OPT_IN_TARGETS = ["warpfactory"] as const;
/**
 * Expand the wildcard target (`*`) to every ordinary non-legacy tool target.
 * Legacy aliases, package-root targets and opt-in targets are excluded
 * because they must be requested explicitly. A target whose conflicting partner is listed
 * explicitly next to `*` is left out too, so `["*", "opencodev1"]` means
 * "everything, with OpenCode 1.x instead of OpenCode" rather than both.
 * Shared by `Config.getTargets()` and `extractConfigFileTargets()` so the two
 * never drift.
 */
export function expandWildcardTargets({
  explicitTargets = [],
}: { explicitTargets?: readonly string[] } = {}): ToolTarget[] {
  const displaced = new Set<string>();
  for (const [target1, target2] of CONFLICTING_TARGET_PAIRS) {
    if (explicitTargets.includes(target1)) displaced.add(target2);
    if (explicitTargets.includes(target2)) displaced.add(target1);
  }
  return ALL_TOOL_TARGETS.filter(
    (target) =>
      !LEGACY_TARGETS.includes(target as (typeof LEGACY_TARGETS)[number]) &&
      !PACKAGING_TOOL_TARGETS.includes(target as (typeof PACKAGING_TOOL_TARGETS)[number]) &&
      !OPT_IN_TARGETS.includes(target as (typeof OPT_IN_TARGETS)[number]) &&
      !displaced.has(target),
  );
}

/**
 * Validates that the user-authored config does not double-define the
 * target set by combining the object form of `targets` with `features`.
 *
 * Rule: if `targets` is in object form, `features` must be omitted (the
 * per-target feature config lives inside the `targets` object).
 *
 * This is called on *user-authored* config (a file load or an explicit
 * programmatic construction) before defaults are merged in — the defaults
 * only ever use the array forms, so they cannot trigger a false positive.
 *
 * Throws with a message naming the field to remove.
 */
export const assertTargetsFeaturesExclusive = ({
  targets,
  features,
}: {
  targets?: RulesyncConfigTargets;
  features?: RulesyncFeatures;
}): void => {
  const targetsIsObject = targets !== undefined && !Array.isArray(targets);

  if (targetsIsObject && features !== undefined) {
    throw new Error(
      "Invalid config: when 'targets' is in object form, 'features' must be omitted. " +
        "Declare per-target features inside the 'targets' object instead.",
    );
  }
};

/**
 * Rejects a single user-authored config file (or a single programmatic
 * construction) that defines both `inputRoot` and `inputRoots` — the two
 * fields express the same setting at singular vs. list level and cannot
 * be combined within one file without ambiguity.
 *
 * The check is intentionally per-file: base and local config files can each
 * be valid in isolation and merge into a state where both survive, and the
 * resolver picks `inputRoots` in that case (see `resolveEffectiveInputRoots`).
 * Only a single file declaring both is a genuine authoring error.
 */
export const assertInputRootFieldsExclusive = ({
  inputRoot,
  inputRoots,
}: {
  inputRoot?: string;
  inputRoots?: string[];
}): void => {
  if (inputRoot !== undefined && inputRoots !== undefined) {
    throw new Error(
      "Invalid config: 'inputRoot' and 'inputRoots' cannot be combined. " +
        "Remove 'inputRoot' and keep 'inputRoots', or reduce 'inputRoots' to a single-element " +
        "'inputRoot' string.",
    );
  }
};

/**
 * Rejects an explicitly supplied empty `inputRoots` list. Omitting the field
 * selects the conventional default, while an empty list has no meaningful
 * source-tree semantics and must not be treated as an absent override.
 */
export const assertInputRootsNonEmpty = ({ inputRoots }: { inputRoots?: string[] }): void => {
  if (inputRoots !== undefined && inputRoots.length === 0) {
    throw new Error("Invalid config: 'inputRoots' must be non-empty.");
  }
};

/**
 * Normalizes a post-resolution `ConfigParams` input by rejecting the case
 * where both `targets` and `features` are undefined — a degenerate state
 * that would silently produce a no-op config (no targets, no features).
 *
 * Defaults applied by `ConfigResolver` always supply at least one of the
 * two, so this guard only fires for programmatic `new Config(...)` callers
 * that forgot to pass either field.
 */
const assertTargetsOrFeaturesProvided = ({
  targets,
  features,
}: {
  targets?: RulesyncConfigTargets;
  features?: RulesyncFeatures;
}): void => {
  if (targets === undefined && features === undefined) {
    throw new Error("Invalid config: at least one of 'targets' or 'features' must be provided.");
  }
};

export class Config {
  private readonly outputRoots: OutputRoots;
  private readonly targets: RulesyncConfigTargets;
  private readonly features: RulesyncFeatures;
  /**
   * Cached list of validated `ToolTarget` keys for the object form of
   * `targets`. Populated in the constructor after `validateObjectFormTargetKeys`
   * so `getTargets()` does not rebuild the `ALL_TOOL_TARGETS` set on every call.
   * Undefined when `this.targets` is in array form.
   */
  private readonly objectFormTargetKeys: ToolTarget[] | undefined;
  private readonly configFileTargets: ToolTarget[] | undefined;
  private readonly configFileSelection: ConfigParams["configFileSelection"];
  private readonly defaultedSelection: ConfigParams["defaultedSelection"];
  private readonly verbose: boolean;
  private readonly delete: boolean;
  private readonly global: boolean;
  private readonly silent: boolean;
  private readonly simulateCommands: boolean;
  private readonly simulateSubagents: boolean;
  private readonly simulateSkills: boolean;
  // `undefined` when the config file does not set it, so a target whose
  // hooks file is user-managed (Codebuff) can preserve by default.
  private readonly preserveUnownedHooks: boolean | undefined;
  private readonly preserveUnmanagedRuleContent: boolean;
  private readonly preserveUnownedSkills: boolean;
  private readonly preservedSkillNames: string[];
  private readonly preserveUnownedMcpServers: boolean;
  private readonly deriveSubprojectPathFromGlobs: boolean;
  private readonly flattenedCommandNaming: FlattenedCommandNaming;
  private readonly language: Language | undefined;
  private readonly gitignoreTargetsOnly: boolean;
  private readonly gitignoreDestination: GitignoreDestination;
  private readonly dryRun: boolean;
  private readonly check: boolean;
  private readonly retireTargets: ToolTarget[];
  private readonly retireFeatures: RulesyncFeatures | undefined;
  /**
   * Ordered, absolute-path list of rulesync source trees. Each entry is a
   * source tree itself — the directory that directly contains `rules/`,
   * `skills/`, `mcp.jsonc`, etc. No implicit `.rulesync/` join is applied.
   *
   * Always non-empty by construction — the constructor either normalizes
   * an `inputRoot`/`inputRoots` input or falls back to a single-element
   * list containing `join(<cwd>, ".rulesync")`.
   *
   * `inputRoot` (singular) is a deprecated backward-compatibility alias
   * that expands to `[join(inputRoot, ".rulesync")]`.
   *
   * Typed as a non-empty tuple so the one internal caller that legitimately
   * needs "the primary root" (`normalizeConfigFilePath` fallback) can index
   * `[0]` without a runtime null-check.
   */
  private readonly inputRoots: [string, ...string[]];
  private readonly configFilePath: string;
  private readonly configFileGlobal: boolean;
  private readonly sources: SourceEntry[];

  constructor({
    features,
    verbose,
    delete: isDelete,
    global,
    silent,
    simulateCommands,
    simulateSubagents,
    simulateSkills,
    preserveUnownedHooks,
    preserveUnmanagedRuleContent,
    preserveUnownedSkills,
    preserveUnownedMcpServers,
    deriveSubprojectPathFromGlobs,
    flattenedCommandNaming,
    language,
    gitignoreTargetsOnly,
    gitignoreDestination,
    dryRun,
    check,
    retireFeatures,
    inputRoot,
    inputRoots,
    configFilePath,
    configFileGlobal,
    sources,
    configFileTargets,
    configFileSelection,
    defaultedSelection,
    ...aliasedParams
  }: ConfigParams) {
    const { targets, outputRoots, retireTargets } = resolveConfigTargetAliases(aliasedParams);
    // Defense-in-depth: enforce the same mutual-exclusivity rule that the
    // file loader applies, so programmatic `new Config(...)` callers can't
    // silently enter the double-defined state. `assertTargetsFeaturesExclusive`
    // is safe to run twice on file-loader inputs — the check is idempotent.
    assertTargetsFeaturesExclusive({ targets, features });
    assertInputRootFieldsExclusive({ inputRoot, inputRoots });
    assertInputRootsNonEmpty({ inputRoots });
    // Reject the degenerate "both undefined" state so `new Config(...)` callers
    // can't accidentally produce a no-op config. Defaults in `ConfigResolver`
    // always populate at least one side, so this only fires for programmatic
    // construction paths.
    assertTargetsOrFeaturesProvided({ targets, features });

    // Note: the deprecation warning for the object form under `features` is
    // emitted once by `ConfigResolver` after merging configs. We intentionally
    // do NOT emit it from the constructor to avoid surprise logs in tests or
    // programmatic callers that construct `Config` directly; callers wanting
    // the warning should go through `ConfigResolver.resolve`.

    const resolvedTargets: RulesyncConfigTargets = targets ?? [];
    const resolvedFeatures: RulesyncFeatures = features ?? [];

    // Reject unknown keys in the object form of `targets`. Array-form values
    // are already validated at the schema level.
    this.validateObjectFormTargetKeys(resolvedTargets);
    this.validateObjectFormOutputRootKeys(outputRoots);

    // Validate conflicting targets (accepts array and object forms)
    this.validateConflictingTargets(resolvedTargets);

    // Validate --dry-run and --check are mutually exclusive
    if (dryRun && check) {
      throw new Error("--dry-run and --check cannot be used together");
    }

    this.outputRoots = outputRoots;
    this.targets = resolvedTargets;
    this.features = resolvedFeatures;
    this.objectFormTargetKeys = isRulesyncConfigTargetsObject(resolvedTargets)
      ? Config.filterValidToolTargets(Object.keys(resolvedTargets))
      : undefined;
    this.configFileTargets = configFileTargets;
    this.configFileSelection = configFileSelection;
    this.defaultedSelection = defaultedSelection;
    this.verbose = verbose;
    this.delete = isDelete;

    this.global = global ?? false;
    this.silent = silent ?? false;
    this.simulateCommands = simulateCommands ?? false;
    this.simulateSubagents = simulateSubagents ?? false;
    this.simulateSkills = simulateSkills ?? false;
    this.preserveUnownedHooks = preserveUnownedHooks;
    // `=== true` rather than `?? false` keeps the constructor under the complexity limit.
    this.preserveUnmanagedRuleContent = preserveUnmanagedRuleContent === true;
    // `=== true` rather than `?? false`: same result, and it keeps the
    // constructor under the lint complexity limit.
    this.preserveUnownedSkills = preserveUnownedSkills === true;
    this.preservedSkillNames = toPreservedSkillNames(preserveUnownedSkills);
    this.preserveUnownedMcpServers = preserveUnownedMcpServers === true;
    this.deriveSubprojectPathFromGlobs = deriveSubprojectPathFromGlobs ?? false;
    this.flattenedCommandNaming = flattenedCommandNaming ?? "basename";
    this.language = language;
    this.gitignoreTargetsOnly = gitignoreTargetsOnly ?? true;
    this.gitignoreDestination = gitignoreDestination ?? "gitignore";
    this.dryRun = dryRun ?? false;
    this.check = check ?? false;
    this.retireTargets = [...new Set(retireTargets ?? [])];
    this.retireFeatures = retireFeatures;
    this.validateRetireTargets({ configFileTargets });
    // Capture the input roots once at construction time so subsequent
    // `getInputRoots()` calls are pure (independent of any later `chdir`).
    // Relative entries are resolved against the current working directory
    // eagerly for the same reason; the schema accepts them because they're
    // a legitimate input form, and we normalize them here.
    //
    // The `process.cwd()` fallback only fires for direct programmatic
    // construction (e.g. `new Config({ ... })` in tests or `src/lib/init.ts`).
    // The standard `ConfigResolver.resolve` path always supplies a
    // pre-resolved absolute list, so this branch is unreachable from the
    // CLI / programmatic-API surface.
    this.inputRoots = normalizeInputRoots({ inputRoot, inputRoots });

    // `inputRoots[0]` is now the primary source tree itself (e.g. `.rulesync`
    // or `.rulesync.local`); the config file conventionally lives one level
    // up from it, so anchor the fallback there.
    this.configFilePath = normalizeConfigFilePath({
      configFilePath,
      anchorDir: dirname(this.inputRoots[0]),
    });

    this.configFileGlobal = configFileGlobal === true;
    this.sources = sources ?? [];
  }

  /**
   * Rejects unknown keys (and the special `*` key) in the object form of
   * `targets`. For the array form this is already enforced at the schema
   * level via `v.picklist(ALL_TOOL_TARGETS_WITH_WILDCARD)`; for the object form
   * `v.record(v.string(), ...)` intentionally accepts any string key, so the
   * validation lives here instead, with a message that lists the valid names.
   */
  private validateObjectFormTargetKeys(targets: RulesyncConfigTargets): void {
    if (Array.isArray(targets)) return;
    const validTargets = new Set<string>(ALL_TOOL_TARGETS);
    for (const key of Object.keys(targets)) {
      if (key === "*") {
        throw new Error(
          "Invalid target '*' in object form: wildcard is only supported in the " +
            "array form `targets: ['*']`. Per-target options cannot be attached to a wildcard.",
        );
      }
      if (!validTargets.has(key)) {
        throw new Error(
          `Unknown target '${stripControlCharacters(key)}'. Valid targets: ${ALL_TOOL_TARGETS.join(", ")}.`,
        );
      }
    }
  }

  /**
   * A retired feature must not also be generated for the retired target: the
   * run would write its outputs and sweep them in the same breath. A target
   * that is still configured may only retire features it no longer has. The
   * configuration file's targets count too, so a `--targets` run cannot retire
   * a feature the project still declares for that target.
   */
  private validateRetireTargets({
    configFileTargets,
  }: {
    configFileTargets: ToolTarget[] | undefined;
  }): void {
    if (this.retireTargets.length === 0) return;
    // The CLI flag reaches here without passing through the schema.
    const validTargets = new Set<string>(ALL_TOOL_TARGETS);
    for (const target of this.retireTargets) {
      if (!validTargets.has(target)) {
        throw new Error(
          `Unknown target '${stripControlCharacters(target)}' in retireTargets. Valid targets: ${ALL_TOOL_TARGETS.join(", ")}.`,
        );
      }
    }
    // With object-form `targets`, the CLI `--features` list reaches only
    // here, never the run's own feature validation.
    const validFeatures = new Set<string>([...ALL_FEATURES, "*"]);
    for (const feature of this.retireFeatures ?? []) {
      if (!validFeatures.has(feature)) {
        throw new Error(
          `Unknown feature '${stripControlCharacters(feature)}' in --features. Valid features: ${ALL_FEATURES.join(", ")}.`,
        );
      }
    }
    const activeTargets = new Set([...this.getTargets(), ...(configFileTargets ?? [])]);
    const retireFeatures = this.getRetireFeatures();
    const conflicts = this.retireTargets.flatMap((target) => {
      if (!activeTargets.has(target)) return [];
      const generated = new Set([
        ...this.getFeatures(target),
        ...this.getConfigFileFeatures(target),
      ]);
      const features = retireFeatures.filter((feature) => generated.has(feature));
      return features.length > 0 ? [`${target} (${features.join(", ")})`] : [];
    });
    if (conflicts.length > 0) {
      throw new Error(
        `Cannot retire target(s) that are still configured: ${conflicts.join("; ")}. Remove them from 'targets', or the retired features from their configuration, first.`,
      );
    }
  }

  private validateObjectFormOutputRootKeys(outputRoots: OutputRoots): void {
    if (Array.isArray(outputRoots)) return;
    const validTargets = new Set<string>(ALL_TOOL_TARGETS);
    for (const key of Object.keys(outputRoots)) {
      if (!validTargets.has(key)) {
        throw new Error(
          `Unknown outputRoots target '${stripControlCharacters(key)}'. Valid targets: ${ALL_TOOL_TARGETS.join(", ")}.`,
        );
      }
    }
  }

  private validateConflictingTargets(targets: RulesyncConfigTargets): void {
    // Wildcard (*) doesn't include legacy targets, so conflicts can only
    // occur when both sides of a conflicting pair are explicitly present.
    // For the object form this means "both keys are present"; for the
    // array form this means "both values are present".
    const has = (target: string): boolean => {
      if (Array.isArray(targets)) {
        return targets.includes(target as RulesyncTargets[number]);
      }
      return Object.prototype.hasOwnProperty.call(targets, target);
    };
    for (const [target1, target2] of CONFLICTING_TARGET_PAIRS) {
      if (has(target1) && has(target2)) {
        throw new Error(
          `Conflicting targets: '${target1}' and '${target2}' cannot be used together. Please choose one.`,
        );
      }
    }
  }

  public getOutputRoots(): string[];
  public getOutputRoots(target: ToolTarget): string[];
  public getOutputRoots(target?: ToolTarget): string[] {
    if (Array.isArray(this.outputRoots)) {
      return this.outputRoots;
    }

    if (target) {
      const targetOutputRoots = this.outputRoots[target];
      if (targetOutputRoots === undefined) return [];
      return Array.isArray(targetOutputRoots) ? targetOutputRoots : [targetOutputRoots];
    }

    const allRoots: string[] = [];
    for (const value of Object.values(this.outputRoots)) {
      if (value === undefined) continue;
      allRoots.push(...(Array.isArray(value) ? value : [value]));
    }
    return [...new Set(allRoots)];
  }

  /**
   * Filter an arbitrary string-key list down to the known `ToolTarget` set,
   * skipping `*` (which is only meaningful as an array element, not a key).
   */
  private static filterValidToolTargets(keys: Iterable<string>): ToolTarget[] {
    const validTargets = new Set<string>(ALL_TOOL_TARGETS);
    const result: ToolTarget[] = [];
    for (const key of keys) {
      if (key === "*") continue;
      if (!validTargets.has(key)) continue;
      result.push(key as ToolTarget);
    }
    return result;
  }

  public getTargets(): ToolTargets {
    // Object form on `targets`: the validated key list was cached in the
    // constructor, so this returns the pre-computed array without re-scanning.
    if (this.objectFormTargetKeys !== undefined) {
      return this.objectFormTargetKeys;
    }

    // At this point `this.targets` is narrowed to the array form (the
    // object form was handled above).
    const arrayTargets: RulesyncTargets = Array.isArray(this.targets) ? this.targets : [];

    if (arrayTargets.includes("*")) {
      return [
        ...new Set([
          ...expandWildcardTargets({ explicitTargets: arrayTargets }),
          ...arrayTargets.filter((target): target is ToolTarget => target !== "*"),
        ]),
      ];
    }

    return arrayTargets.filter((target): target is ToolTarget => target !== "*");
  }

  /**
   * Whether the user named `target`, as opposed to getting it from a `*`
   * wildcard or from the built-in default.
   */
  public isNamedTarget(target: ToolTarget): boolean {
    if (this.defaultedSelection?.targets) return false;
    return isRulesyncConfigTargetsObject(this.targets)
      ? Object.hasOwn(this.targets, target)
      : this.targets.includes(target);
  }

  /**
   * Whether the user named both `target` and `feature`, as opposed to getting
   * either from a `*` wildcard or from the built-in defaults. `generate
   * --strict` fails only on a skipped pair that is named, so `targets: ["*"]`
   * never fails it, and neither does the `rules` feature that no `features`
   * asked for.
   */
  public isNamedRequest({ target, feature }: { target: ToolTarget; feature: Feature }): boolean {
    if (!this.isNamedTarget(target)) return false;
    if (this.defaultedSelection?.features) return false;
    if (isRulesyncConfigTargetsObject(this.targets)) {
      const value = this.targets[target];
      if (!value) return false;
      return Array.isArray(value) ? value.includes(feature) : isFeatureValueEnabled(value[feature]);
    }
    return this.features.includes(feature);
  }

  /**
   * The selected features Rulesync does not know, e.g. a misspelled
   * `--features` entry. The configuration file's schema refuses such a name in
   * a list, but the command line and the per-feature object form reach here
   * unchecked. Read as authored, because expanding a `*` drops what is beside it.
   */
  public getUnknownFeatures(): string[] {
    const knownNames = new Set<string>([...ALL_FEATURES, "*", GITIGNORE_DESTINATION_KEY]);
    const authored = isRulesyncConfigTargetsObject(this.targets)
      ? Object.values(this.targets).flatMap((value): string[] => {
          if (value === undefined || Array.isArray(value)) return value ?? [];
          return Object.keys(value).filter((feature) => isFeatureValueEnabled(value[feature]));
        })
      : this.features;
    return [...new Set<string>(authored)].filter((feature) => !knownNames.has(feature));
  }

  public getConfigFileTargets(): ToolTarget[] {
    return this.configFileTargets ?? this.getTargets();
  }

  /**
   * The features `target` has for a run over the configuration file's
   * targets, i.e. what `rulesync generate` without `--targets` would produce
   * for it (a CLI `--features` still applies to array-form targets). Falls
   * back to {@link getFeatures} when no configuration file declared `targets`.
   */
  public getConfigFileFeatures(target: ToolTarget): Features {
    const selection = this.configFileSelection;
    if (selection === undefined) {
      return this.getFeatures(target);
    }
    return Config.resolveTargetFeatures({
      targets: selection.targets,
      features: selection.features ?? [],
      target,
    });
  }

  /**
   * The options `target` sets for `feature` in the configuration file, for
   * the same run as {@link getConfigFileFeatures}. Falls back to
   * {@link getFeatureOptions} when no configuration file declared `targets`.
   */
  public getConfigFileFeatureOptions(
    target: ToolTarget,
    feature: Feature,
  ): FeatureOptions | undefined {
    const selection = this.configFileSelection;
    if (selection === undefined) {
      return this.getFeatureOptions(target, feature);
    }
    return Config.resolveFeatureOptions({ targets: selection.targets, target, feature });
  }

  public getFeatures(): Features;
  public getFeatures(target: ToolTarget): Features;
  public getFeatures(target?: ToolTarget): Features {
    if (target) {
      return Config.resolveTargetFeatures({
        targets: this.targets,
        features: this.features,
        target,
      });
    }
    // New object form on `targets`: per-target features come from the
    // targets object values.
    if (isRulesyncConfigTargetsObject(this.targets)) {
      return Config.collectAllFeatures(Object.values(this.targets));
    }
    return Config.normalizeFeatureList(this.features);
  }

  private static resolveTargetFeatures({
    targets,
    features,
    target,
  }: {
    targets: RulesyncConfigTargets;
    features: RulesyncFeatures;
    target: ToolTarget;
  }): Features {
    // New object form on `targets`: per-target features come from the
    // targets object values.
    if (isRulesyncConfigTargetsObject(targets)) {
      const value = targets[target];
      return value ? Config.normalizeTargetFeatures(value) : [];
    }
    // Array format - traditional behavior
    return Config.normalizeFeatureList(features);
  }

  private static normalizeFeatureList(features: RulesyncFeatures): Features {
    if (features.includes("*")) {
      return [...ALL_FEATURES];
    }
    return features.filter((feature): feature is Feature => feature !== "*");
  }

  /**
   * Normalize a per-target features value (array or per-feature object) into
   * the flat list of enabled features.
   */
  private static normalizeTargetFeatures(value: PerTargetFeaturesValue): Features {
    if (Array.isArray(value)) {
      if (value.length === 0) return [];
      if (value.includes("*")) return [...ALL_FEATURES];
      return value.filter((feature): feature is Feature => feature !== "*");
    }
    // Per-feature object form: keys with truthy values are enabled.
    if (isFeatureValueEnabled(value["*"])) {
      return [...ALL_FEATURES];
    }
    const enabled: Feature[] = [];
    for (const [key, val] of Object.entries(value)) {
      if (key === "*") continue;
      if (!isFeatureValueEnabled(val)) continue;
      enabled.push(key as Feature);
    }
    return enabled;
  }

  /**
   * Collect the union of features across all per-target values.
   * Used when `getFeatures()` is called without a target in object mode.
   */
  private static collectAllFeatures(
    values: Iterable<PerTargetFeaturesValue | undefined>,
  ): Features {
    const allFeatures: Feature[] = [];
    for (const value of values) {
      if (!value) continue;
      const normalized = Config.normalizeTargetFeatures(value);
      for (const feature of normalized) {
        if (!allFeatures.includes(feature)) {
          allFeatures.push(feature);
        }
      }
      if (allFeatures.length === ALL_FEATURES.length) {
        return allFeatures;
      }
    }
    return allFeatures;
  }

  /**
   * Returns the per-feature options object for a given target/feature, if any.
   * Returns `undefined` when no per-feature options were provided or when the
   * feature is not enabled for the given target.
   */
  public getFeatureOptions(target: ToolTarget, feature: Feature): FeatureOptions | undefined {
    return Config.resolveFeatureOptions({ targets: this.targets, target, feature });
  }

  private static resolveFeatureOptions({
    targets,
    target,
    feature,
  }: {
    targets: RulesyncConfigTargets;
    target: ToolTarget;
    feature: Feature;
  }): FeatureOptions | undefined {
    const value = isRulesyncConfigTargetsObject(targets) ? targets[target] : undefined;
    if (!value || Array.isArray(value)) {
      return undefined;
    }
    const perFeature: PerFeatureConfig = value;
    const featureValue = perFeature[feature];
    if (featureValue && typeof featureValue === "object" && isFeatureValueEnabled(featureValue)) {
      return featureValue;
    }
    return undefined;
  }

  public getRootGitignoreDestination(): GitignoreDestination {
    return this.gitignoreDestination;
  }

  public getGitignoreDestination(target: ToolTarget, feature?: Feature): GitignoreDestination {
    const rootLevel = this.gitignoreDestination;
    if (!isRulesyncConfigTargetsObject(this.targets)) {
      return rootLevel;
    }
    const targetValue = this.targets[target];
    if (!targetValue || Array.isArray(targetValue)) {
      return rootLevel;
    }

    const perFeature: PerFeatureConfig = targetValue;
    const toolLevel = Config.parseGitignoreDestination(perFeature[GITIGNORE_DESTINATION_KEY]);
    if (feature) {
      const featureValue = perFeature[feature];
      if (featureValue && typeof featureValue === "object" && !Array.isArray(featureValue)) {
        const featureLevel = Config.parseGitignoreDestination(
          featureValue[GITIGNORE_DESTINATION_KEY],
        );
        if (featureLevel) {
          return featureLevel;
        }
      }
    }
    return toolLevel ?? rootLevel;
  }

  private static parseGitignoreDestination(value: unknown): GitignoreDestination | undefined {
    const result = v.safeParse(GitignoreDestinationSchema, value);
    return result.success ? result.data : undefined;
  }

  public getVerbose(): boolean {
    return this.verbose;
  }

  public getDelete(): boolean {
    return this.delete;
  }

  /**
   * Targets whose managed outputs `generate` removes for
   * {@link getRetireFeatures}. A target may also be in {@link getTargets} when
   * none of those features is generated for it.
   */
  public getRetireTargets(): ToolTarget[] {
    return this.retireTargets;
  }

  public getRetireFeatures(): Features {
    return this.retireFeatures === undefined
      ? this.getFeatures()
      : [...new Set(Config.normalizeFeatureList(this.retireFeatures))];
  }

  public getGlobal(): boolean {
    return this.global;
  }

  public getSilent(): boolean {
    return this.silent;
  }

  public getSimulateCommands(): boolean {
    return this.simulateCommands;
  }

  /**
   * `preserveUnownedHooks` as the config file sets it, or `undefined` when it
   * does not: the hooks processor then applies each target's default (off
   * everywhere except Codebuff's user-managed `~/.agents/hooks.json`).
   */
  public getPreserveUnownedHooks(): boolean | undefined {
    return this.preserveUnownedHooks;
  }

  public getPreserveUnmanagedRuleContent(): boolean {
    return this.preserveUnmanagedRuleContent;
  }

  /**
   * True only for `"preserveUnownedSkills": true`, which keeps every skill the
   * run did not generate. The list form is reported by
   * {@link getPreservedSkillNames} instead and leaves this false, since it lets
   * the sweep remove every skill it does not name.
   */
  public getPreserveUnownedSkills(): boolean {
    return this.preserveUnownedSkills;
  }

  /**
   * The skill names the list form of `preserveUnownedSkills` keeps out of the
   * `--delete` sweep, or an empty list for the boolean form.
   */
  public getPreservedSkillNames(): string[] {
    return [...this.preservedSkillNames];
  }

  public getPreserveUnownedMcpServers(): boolean {
    return this.preserveUnownedMcpServers;
  }

  public getFlattenedCommandNaming(): FlattenedCommandNaming {
    return this.flattenedCommandNaming;
  }

  /**
   * The configured response language, or `undefined` when `rulesync.jsonc`
   * does not set one — in which case generation leaves language alone.
   */
  public getLanguage(): Language | undefined {
    return this.language;
  }

  public getSimulateSubagents(): boolean {
    return this.simulateSubagents;
  }

  public getSimulateSkills(): boolean {
    return this.simulateSkills;
  }

  public getDeriveSubprojectPathFromGlobs(): boolean {
    return this.deriveSubprojectPathFromGlobs;
  }

  public getGitignoreTargetsOnly(): boolean {
    return this.gitignoreTargetsOnly;
  }

  public getDryRun(): boolean {
    return this.dryRun;
  }

  public getCheck(): boolean {
    return this.check;
  }

  /**
   * Returns the ordered list of rulesync source trees. Each entry is the
   * source tree itself — the directory that directly contains `rules/`,
   * `skills/`, `mcp.jsonc`, etc. Values are absolute paths captured at
   * config-construction time, so this accessor is pure and never depends on
   * a live `process.cwd()` read.
   *
   * The returned tuple is always non-empty: when no `inputRoot`/`inputRoots`
   * was supplied, `[join(process.cwd(), ".rulesync")]` is snapshotted once
   * during construction. The first entry is the required base source tree.
   * Later entries are optional overlays and may be absent; when present, they
   * take precedence when the same relative source path exists in more than
   * one root (see per-feature merge policies in the processor
   * `loadRulesync*` methods).
   */
  public getInputRoots(): readonly [string, ...string[]] {
    return this.inputRoots;
  }

  /**
   * Returns the absolute path of the configuration file this config was
   * resolved from. The file itself may not exist — `rulesync` runs fine
   * without one — so callers must treat this as a location, not a guarantee.
   */
  public getConfigFilePath(): string {
    return this.configFilePath;
  }

  /** Whether the configuration file itself sets `global: true`. */
  public isConfigFileGlobal(): boolean {
    return this.configFileGlobal;
  }

  public getSources(): SourceEntry[] {
    return this.sources;
  }

  /**
   * Returns true if either dry-run or check mode is enabled.
   * In both modes, no files should be written.
   */
  public isPreviewMode(): boolean {
    return this.dryRun || this.check;
  }
}

/**
 * The `rules` options for `target` in a run, with the `include` rule selection
 * always read from the configuration file. `--targets` replaces the object
 * form of `targets`, and with it every per-target option, but a target that
 * selects its rules there must not receive every rule just because it was
 * picked with `--targets`: that would write the rules the user deliberately
 * kept away from it.
 */
export function getRulesFeatureOptions(
  config: Pick<Config, "getFeatureOptions" | "getConfigFileFeatureOptions">,
  target: ToolTarget,
): FeatureOptions | undefined {
  const options = config.getFeatureOptions(target, "rules");
  if (options !== undefined && "include" in options) {
    return options;
  }
  const configFileOptions = config.getConfigFileFeatureOptions(target, "rules");
  if (configFileOptions === undefined || !("include" in configFileOptions)) {
    return options;
  }
  return { ...options, include: configFileOptions.include };
}
