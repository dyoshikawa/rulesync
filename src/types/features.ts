import { meta, z } from "zod/mini";

const ACTIVE_FEATURES_BEFORE_IGNORE = ["rules"] as const;
const ACTIVE_FEATURES_AFTER_IGNORE = [
  "mcp",
  "models",
  "subagents",
  "commands",
  "skills",
  "hooks",
  "permissions",
  "checks",
  "workflows",
] as const;

export const ALL_FEATURES = [
  ...ACTIVE_FEATURES_BEFORE_IGNORE,
  "ignore",
  ...ACTIVE_FEATURES_AFTER_IGNORE,
] as const;

export const ALL_FEATURES_WITH_WILDCARD = [...ALL_FEATURES, "*"] as const;

/**
 * Features that remain accepted for compatibility but are superseded by a
 * newer feature. Maps each deprecated feature to its replacement; consumers
 * (e.g. `rulesync doctor`) derive their deprecation warnings from this map so
 * the set cannot drift from the schema above.
 */
export const DEPRECATED_FEATURE_REPLACEMENTS: Readonly<Record<string, string>> = {
  ignore: "permissions",
};

const ACTIVE_FEATURES = [
  ...ACTIVE_FEATURES_BEFORE_IGNORE,
  ...ACTIVE_FEATURES_AFTER_IGNORE,
] as const;

const DeprecatedIgnoreFeatureSchema = z.literal("ignore").check(
  meta({
    deprecated: true,
    description:
      "Deprecated: use the permissions feature. Ignore remains supported for compatibility throughout Rulesync 14.x.",
  }),
);

const FeatureSchema = z.union([z.enum(ACTIVE_FEATURES), DeprecatedIgnoreFeatureSchema]);

export type Feature = z.infer<typeof FeatureSchema>;

const FeaturesSchema = z.array(FeatureSchema);

export type Features = z.infer<typeof FeaturesSchema>;

// Type for individual feature array with wildcard support
type FeatureWithWildcard = Feature | "*";
const FeatureWithWildcardSchema = z.union([
  z.enum([...ACTIVE_FEATURES, "*"]),
  DeprecatedIgnoreFeatureSchema,
]);
// "gitexclude" writes to the repository-local, untracked `info/exclude` file
// under Git's common directory (usually `.git/info/exclude`).
export const GitignoreDestinationSchema = z.enum(["gitignore", "gitattributes", "gitexclude"]);
export type GitignoreDestination = z.infer<typeof GitignoreDestinationSchema>;

// Naming strategy for command files flattened for tools without subdirectory
// support: "basename" keeps only the filename (`pj/test.md` -> `test.md`,
// colliding paths overwrite each other), "path" joins the directory segments
// into the filename (`pj/test.md` -> `pj-test.md`), which reduces collisions
// but cannot rule them out (a literal `pj-test.md` also maps to `pj-test.md`,
// last write wins); the collision warning still applies.
export const FlattenedCommandNamingSchema = z.enum(["basename", "path"]);
export type FlattenedCommandNaming = z.infer<typeof FlattenedCommandNamingSchema>;

// Free-form options object that may be passed for a specific feature.
// Each tool/feature is responsible for parsing and validating its own keys.
export type FeatureOptions = Record<string, unknown>;

// Schema for features - supports both array and per-target object formats
// Array format: ["rules", "ignore", ...] or ["*"]
// Object format (array per target): { "copilot": ["commands"], "agentsmd": ["rules", "mcp"] }
// Object format (per-feature options per target):
//   { "claudecode": { "ignore": { "fileMode": "local" }, "rules": true } }
const FeatureOptionsSchema = z.record(z.string(), z.unknown());
const FeatureValueSchema = z.union([z.boolean(), FeatureOptionsSchema, GitignoreDestinationSchema]);
// NOTE: We use `z.string()` as the key schema instead of `z.enum(...)` because
// `z.record(z.enum(...))` requires ALL enum members to be present, which
// rejects valid partial configs like `{ ignore: { fileMode: "local" } }`.
// Unknown feature names (typos) are caught at runtime by
// `warnInvalidFeatures` in gitignore-entries.ts instead of at parse time.
const PerFeatureConfigSchema = z.record(z.string(), FeatureValueSchema);
export const PerTargetFeaturesValueSchema = z.union([
  z.array(FeatureWithWildcardSchema),
  PerFeatureConfigSchema,
]);
export const RulesyncFeaturesSchema = z.array(FeatureWithWildcardSchema);

// zod's `z.record(K, V)` infers `Record<K, V>` (non-partial), but at runtime
// missing keys are perfectly valid. We surface that to TS by wrapping the
// inferred types in `Partial<...>` so callers can provide just the subset of
// targets / features they care about.

// Per-feature configuration map for a single target.
// Example: { ignore: { fileMode: "local" }, rules: true }
export type PerFeatureConfig = Partial<z.infer<typeof PerFeatureConfigSchema>>;

// Per-target features value: either the existing array form or the new
// per-feature object form.
export type PerTargetFeaturesValue = Array<FeatureWithWildcard> | PerFeatureConfig;

export type RulesyncFeatures = Array<FeatureWithWildcard>;

/**
 * Returns true if a per-feature value enables the feature.
 *
 * A feature is considered enabled when its value is exactly `true` or a
 * non-null options object. Anything else (`false`, `undefined`, or any
 * non-object falsy value) leaves the feature disabled. Centralized here so
 * the same predicate can be reused across config normalization, gitignore
 * filtering, and any future per-feature consumers.
 *
 * NOTE: Per-feature options validation is intentionally left to each
 * tool/feature implementation today. There is no central schema registry
 * for `FeatureOptions` yet — when a second tool starts consuming options,
 * consider introducing one (see PR #1452 review feedback) so options can
 * be validated at config load time instead of at use time.
 */
export const isFeatureValueEnabled = (value: unknown): boolean => {
  if (value === true) return true;
  if (typeof value === "object" && value !== null && !Array.isArray(value)) return true;
  return false;
};
