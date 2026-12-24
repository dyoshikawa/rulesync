import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { dump } from "js-yaml";

import { KIRO_PERMISSIONS_FILE_NAME, KIRO_SETTINGS_DIR_PATH } from "../../constants/kiro-paths.js";
import type { AiFileParams } from "../../types/ai-file.js";
import type { KiroSandbox, PermissionAction, PermissionsConfig } from "../../types/permissions.js";
import { isPermissionAction } from "../../types/permissions.js";
import type { ToolFile } from "../../types/tool-file.js";
import type { ToolTarget } from "../../types/tool-targets.js";
import { formatError } from "../../utils/error.js";
import { readFileContentOrNull } from "../../utils/file.js";
import { getKiroRelativeDirPath, getKiroRulesyncOutputRoot } from "../../utils/kiro.js";
import type { Logger } from "../../utils/logger.js";
import { getOrCreateOwn, lookupOwn } from "../../utils/own-lookup.js";
import { isRecord, isStringArray } from "../../utils/type-guards.js";
import { loadYaml } from "../../utils/yaml.js";
import {
  keptKiroOverrideValues,
  type KiroAgent,
  KiroPermissions,
  kiroImportedCategoryScope,
} from "./kiro-permissions.js";
import { createKiroSandboxFile, readKiroSandboxForImport } from "./kiro-sandbox.js";
import { type PermissionCategoryScope, RulesyncPermissions } from "./rulesync-permissions.js";
import { honorAllToolsRestrictions } from "./shadowed-allows.js";
import { CATCH_ALL_PATTERN } from "./shell-command-categories.js";
import { isStricterAction } from "./single-action-collapse.js";
import {
  ToolPermissions,
  type ToolPermissionsAuxiliaryFilesParams,
  type ToolPermissionsFromFileParams,
  type ToolPermissionsFromRulesyncPermissionsParams,
  type ToolPermissionsSettablePaths,
} from "./tool-permissions.js";

// Canonical category -> Kiro capability. `grep`/`glob` are left out on purpose:
// Kiro has no search-only capability, and folding them into `fs_read` would turn
// a narrow search allow into a general read allow.
const CANONICAL_TO_KIRO_CAPABILITY: Record<string, KiroCapability> = {
  bash: "shell",
  read: "fs_read",
  edit: "fs_write",
  write: "fs_write",
  webfetch: "web_fetch",
  websearch: "web_search",
};

// Kiro capability -> canonical category, for import. `fs_write` imports as
// `write` (the canonical `edit` category folds into the same capability).
const KIRO_CAPABILITY_TO_CANONICAL: Record<KiroCapability, string> = {
  shell: "bash",
  fs_read: "read",
  fs_write: "write",
  web_fetch: "webfetch",
  web_search: "websearch",
};

type KiroCapability = "shell" | "fs_read" | "fs_write" | "web_fetch" | "web_search";

const MANAGED_CAPABILITIES = new Set<string>(Object.keys(KIRO_CAPABILITY_TO_CANONICAL));

type KiroCapabilityRule = {
  capability: KiroCapability;
  match?: string[];
  effect: PermissionAction;
};

/**
 * Whether an existing `permissions.yaml` rule can be read back into the
 * canonical model: a rule for a capability rulesync maps, with no `exclude`
 * list (the canonical model has no exclusion). Used on import only.
 */
function isImportableRule(rule: unknown): boolean {
  return (
    isRecord(rule) &&
    typeof rule.capability === "string" &&
    MANAGED_CAPABILITIES.has(rule.capability) &&
    rule.exclude === undefined
  );
}

/**
 * Key identifying one (capability, pattern) pair. The catch-all `*` stands for
 * a match-less rule.
 */
function rulePatternKey(capability: string, pattern: string): string {
  return `${capability}\u0000${pattern}`;
}

type ExistingEntryOutcome = "duplicate" | "conflict" | "unrelated";

/**
 * Classify one existing (capability, pattern, effect) entry against the
 * generated rules: an exact duplicate (same effect) is replaced by the
 * generated rule; a different effect is a conflict and is kept; anything
 * rulesync does not emit is unrelated and kept.
 */
function classifyExistingEntry({
  emitted,
  capability,
  pattern,
  effect,
}: {
  emitted: Map<string, Set<PermissionAction>>;
  capability: string;
  pattern: string;
  effect: unknown;
}): ExistingEntryOutcome {
  const effects = emitted.get(rulePatternKey(capability, pattern));
  if (effects === undefined) return "unrelated";
  return isPermissionAction(effect) && effects.has(effect) ? "duplicate" : "conflict";
}

/**
 * Merge one existing rule against the generated entries (see
 * {@link mergeKiroCapabilityRules}). Returns the rule to keep (possibly with a
 * narrowed `match`), or `undefined` when every entry is an exact duplicate, and
 * how many entries rulesync does not generate.
 */
function mergeExistingRule({
  rule,
  emitted,
  logger,
}: {
  rule: unknown;
  emitted: Map<string, Set<PermissionAction>>;
  logger?: Logger;
}): { rule: unknown; unrelatedEntries: number } {
  if (
    !isRecord(rule) ||
    typeof rule.capability !== "string" ||
    rule.exclude !== undefined ||
    !MANAGED_CAPABILITIES.has(rule.capability) ||
    (rule.match !== undefined && !isStringArray(rule.match))
  ) {
    return { rule, unrelatedEntries: 0 };
  }
  const capability = rule.capability;
  const isCatchAll = rule.match === undefined;
  const patterns = isStringArray(rule.match) ? rule.match : [CATCH_ALL_PATTERN];
  // An empty `match` is not a rule rulesync writes; keep it verbatim.
  if (patterns.length === 0) return { rule, unrelatedEntries: 0 };
  const remaining: string[] = [];
  let unrelatedEntries = 0;
  for (const pattern of patterns) {
    const outcome = classifyExistingEntry({ emitted, capability, pattern, effect: rule.effect });
    if (outcome === "duplicate") continue;
    remaining.push(pattern);
    if (outcome === "unrelated") {
      unrelatedEntries++;
      continue;
    }
    logger?.warn(
      `Kiro permissions.yaml already has a ${capability} rule for "${pattern}" with effect "${String(rule.effect)}"; keeping it alongside the generated rule. Kiro applies the stricter effect (deny > ask > allow).`,
    );
  }
  if (remaining.length === 0) return { rule: undefined, unrelatedEntries };
  if (remaining.length === patterns.length || isCatchAll) return { rule, unrelatedEntries };
  return { rule: { ...rule, match: remaining }, unrelatedEntries };
}

/**
 * Merge the existing rules with the generated ones. Rulesync keeps no
 * ownership record in the file, so it only removes what it is about to write
 * again: an existing rule loses the `match` entries that exactly duplicate a
 * generated (capability, pattern, effect) — a match-less rule counts as the `*`
 * pattern — and is dropped only when no entry is left.
 *
 * Everything else is kept verbatim: rules Kiro saved ("Always allow/deny"),
 * hand-written rules, rules with `exclude`, rules for capabilities rulesync
 * does not map, malformed entries. An existing rule with the same pattern but a
 * different effect is kept too, with a warning: Kiro resolves deny > ask >
 * allow, so the stricter rule still wins and a user's `deny` is never loosened.
 * Rerunning generate is therefore idempotent.
 */
function mergeKiroCapabilityRules({
  existingRules,
  generatedRules,
  logger,
}: {
  existingRules: unknown[];
  generatedRules: KiroCapabilityRule[];
  logger?: Logger;
}): unknown[] {
  const emitted = new Map<string, Set<PermissionAction>>();
  for (const rule of generatedRules) {
    for (const pattern of rule.match ?? [CATCH_ALL_PATTERN]) {
      const key = rulePatternKey(rule.capability, pattern);
      const effects = emitted.get(key) ?? new Set<PermissionAction>();
      effects.add(rule.effect);
      emitted.set(key, effects);
    }
  }

  const kept: unknown[] = [];
  let unrelatedManagedEntries = 0;
  for (const rule of existingRules) {
    const result = mergeExistingRule({ rule, emitted, logger });
    if (result.rule !== undefined) kept.push(result.rule);
    unrelatedManagedEntries += result.unrelatedEntries;
  }

  if (unrelatedManagedEntries > 0) {
    logger?.warn(
      `Kiro permissions.yaml keeps ${unrelatedManagedEntries} existing shell/fs_read/fs_write/web_fetch/web_search rule ${unrelatedManagedEntries === 1 ? "entry" : "entries"} that .rulesync/permissions.json does not generate. Rulesync never removes rules from this file and cannot tell which of these it wrote earlier; delete any stale ones by hand.`,
    );
  }
  return [...kept, ...generatedRules];
}

// Filesystem patterns that name a location independent of the workspace:
// absolute POSIX or Windows drive paths, home-relative paths, or a leading `**`.
const LOCATION_INDEPENDENT_FS_PATTERN = /^(?:\/|~|\*\*|[A-Za-z]:[\\/])/;

/**
 * Permissions adapter for Kiro's capability-based `permissions.yaml` (Kiro IDE
 * 1.0, and the same engine in Kiro CLI V3). Used for the `kiro-cli` and
 * `kiro-ide` targets in **global** scope, where it writes the user-level
 * `~/.kiro/settings/permissions.yaml`. Project scope writes the agent config
 * `.kiro/agents/default.json` through {@link KiroUniversalPermissions}: the
 * workspace-level `permissions.yaml` lives under a hash-derived directory in the
 * home directory, not in the repository, so it cannot be generated.
 *
 * Mapping (rulesync canonical -> Kiro rule):
 *   - Category -> `capability`: `bash` -> `shell`, `read` -> `fs_read`,
 *     `edit`/`write` -> `fs_write`, `webfetch` -> `web_fetch`, `websearch` ->
 *     `web_search`. Other categories are skipped with a warning.
 *   - Action -> `effect` 1:1, including `ask`.
 *   - Pattern -> `match` entry. The catch-all `*` becomes a rule with no `match`
 *     (the whole capability), because a filesystem `*` only matches one path
 *     component in Kiro.
 *
 * Kiro also writes into this file (consent decisions persisted globally), so it
 * is merged, never replaced or deleted: every top-level key other than `rules`
 * is preserved, and existing rules are kept except for entries that exactly
 * repeat a generated rule (see {@link mergeKiroCapabilityRules}). Rulesync
 * never retracts a rule an earlier run wrote; it warns instead. A run that
 * changes nothing returns the existing content verbatim; otherwise the file is
 * re-serialized and its YAML comments are lost.
 *
 * @see https://kiro.dev/docs/permissions/
 */
export class KiroCapabilityPermissions extends ToolPermissions {
  /** The `sandbox.json` read beside this file on import. */
  importedSandbox: KiroSandbox | undefined;

  /**
   * `kiro.toolsSettings` belongs to the project agent config, so a global
   * import never reads it; `kiro.sandbox` is kept when there was no file.
   */
  override getOverrideValuesNotRead({
    existingBlock,
  }: {
    existingBlock: Record<string, unknown>;
  }): Record<string, unknown> {
    return keptKiroOverrideValues({
      existingBlock,
      keys: ["toolsSettings", ...(this.importedSandbox === undefined ? ["sandbox"] : [])],
    });
  }

  constructor(params: AiFileParams) {
    super({ ...params, fileContent: params.fileContent ?? "" });
  }

  /** `edit` and `write` share the `fs_write` capability, which imports as `write`. */
  static override importedCategoryScope(category: string): PermissionCategoryScope {
    return kiroImportedCategoryScope(category);
  }

  override shouldSkipCreationWhenPayloadEmpty(): boolean {
    return true;
  }

  static getSettablePaths(_options?: { global?: boolean }): ToolPermissionsSettablePaths {
    return {
      // The file is global-only. `KIRO_HOME` relocates the Kiro CLI's global
      // directory (see `getKiroRelativeDirPath`).
      relativeDirPath: getKiroRelativeDirPath({
        toolTarget: this.getToolTarget(),
        global: true,
        relativeDirPath: KIRO_SETTINGS_DIR_PATH,
      }),
      relativeFilePath: KIRO_PERMISSIONS_FILE_NAME,
    };
  }

  /** The target this class writes for; {@link KiroCliCapabilityPermissions} narrows it. */
  protected static getToolTarget(): ToolTarget {
    return "kiro-ide";
  }

  static async fromFile({
    outputRoot = process.cwd(),
    validate = true,
  }: ToolPermissionsFromFileParams): Promise<KiroCapabilityPermissions> {
    const paths = this.getSettablePaths({ global: true });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const fileContent = (await readFileContentOrNull(filePath)) ?? "";
    return new this({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent,
      validate,
      global: true,
    });
  }

  static async fromRulesyncPermissions({
    outputRoot = process.cwd(),
    rulesyncPermissions,
    logger,
  }: ToolPermissionsFromRulesyncPermissionsParams): Promise<KiroCapabilityPermissions> {
    const paths = this.getSettablePaths({ global: true });
    const filePath = join(outputRoot, paths.relativeDirPath, paths.relativeFilePath);
    const existingContent = (await readFileContentOrNull(filePath)) ?? "";

    let parsed: unknown;
    try {
      parsed = loadYaml(existingContent) ?? {};
    } catch (error) {
      throw new Error(
        `Failed to parse existing Kiro permissions.yaml at ${filePath}: ${formatError(error)}`,
        { cause: error },
      );
    }
    if (!isRecord(parsed)) {
      throw new Error(`Failed to parse existing Kiro permissions.yaml at ${filePath}: not a map`);
    }
    if (parsed.rules !== undefined && !Array.isArray(parsed.rules)) {
      throw new Error(
        `Failed to parse existing Kiro permissions.yaml at ${filePath}: 'rules' is not a list`,
      );
    }

    const config = rulesyncPermissions.getJson();
    if (config.kiro?.toolsSettings !== undefined) {
      logger?.warn(
        "Kiro permissions: 'kiro.toolsSettings' applies only to the project-scope agent config (.kiro/agents/default.json); ignoring it for ~/.kiro/settings/permissions.yaml.",
      );
    }

    const generatedRules = buildKiroCapabilityRules({ config, logger });
    const rules = mergeKiroCapabilityRules({
      existingRules: parsed.rules ?? [],
      generatedRules,
      logger,
    });

    const next: Record<string, unknown> = { ...parsed };
    if (rules.length > 0 || parsed.rules !== undefined) {
      next.rules = rules;
    }

    return new this({
      outputRoot,
      relativeDirPath: paths.relativeDirPath,
      relativeFilePath: paths.relativeFilePath,
      fileContent: serializeKiroPermissions({ next, parsed, existingContent }),
      validate: true,
      global: true,
    });
  }

  toRulesyncPermissions(): RulesyncPermissions {
    let parsed: unknown;
    try {
      parsed = loadYaml(this.getFileContent()) ?? {};
    } catch (error) {
      throw new Error(
        `Failed to parse Kiro permissions content in ${join(this.getRelativeDirPath(), this.getRelativeFilePath())}: ${formatError(error)}`,
        { cause: error },
      );
    }

    const rules = isRecord(parsed) && Array.isArray(parsed.rules) ? parsed.rules : [];
    const permission: PermissionsConfig["permission"] = {};
    foldKiroCapabilityRules({ rules, permission });

    return this.toRulesyncPermissionsDefault({
      fileContent: JSON.stringify(
        {
          permission,
          ...(this.importedSandbox !== undefined && { kiro: { sandbox: this.importedSandbox } }),
        },
        null,
        2,
      ),
      outputRoot: getKiroRulesyncOutputRoot({ nativeOutputRoot: this.outputRoot }),
    });
  }
}

/**
 * The Kiro CLI's `permissions.yaml`: the same file as
 * {@link KiroCapabilityPermissions}, except that it follows `KIRO_HOME`, which
 * only the Kiro CLI documents.
 */
export class KiroCliCapabilityPermissions extends KiroCapabilityPermissions {
  protected static override getToolTarget(): ToolTarget {
    return "kiro-cli";
  }
}

/**
 * Fold Kiro capability rules into a canonical `permission` block, keeping the
 * stricter action when a pattern is already present (Kiro resolves overlapping
 * rules deny > ask > allow). Rules rulesync cannot read back (unmapped
 * capabilities, `exclude` lists, effects such as `evaluate`) are skipped.
 */
function foldKiroCapabilityRules({
  rules,
  permission,
}: {
  rules: readonly unknown[];
  permission: PermissionsConfig["permission"];
}): void {
  for (const rule of rules) {
    if (!isImportableRule(rule) || !isRecord(rule) || !isPermissionAction(rule.effect)) continue;
    const category = KIRO_CAPABILITY_TO_CANONICAL[rule.capability as KiroCapability];
    const patterns =
      rule.match === undefined ? [CATCH_ALL_PATTERN] : isStringArray(rule.match) ? rule.match : [];
    if (patterns.length === 0) continue;
    const categoryRules = getOrCreateOwn({
      record: permission,
      key: category,
      create: () => ({}),
    });
    for (const pattern of patterns) {
      const previous = lookupOwn({ record: categoryRules, key: pattern });
      if (isStricterAction({ action: rule.effect, existing: previous })) {
        categoryRules[pattern] = rule.effect;
      }
    }
  }
}

/**
 * Convert the canonical `permission` block into Kiro capability rules: one rule
 * per (capability, effect) carrying every non-catch-all pattern as `match`, plus
 * a match-less rule when the catch-all `*` is set.
 *
 * `destination` selects the warnings: `permissions-yaml` is the user-level file
 * that applies to every workspace (relative filesystem patterns are flagged);
 * `agent-config` is the `permissions` block of the project agent config, written
 * next to the V2 fields, whose writer already reports unsupported categories.
 */
function buildKiroCapabilityRules({
  config,
  logger,
  destination = "permissions-yaml",
}: {
  config: PermissionsConfig;
  logger?: Logger;
  destination?: "permissions-yaml" | "agent-config";
}): KiroCapabilityRule[] {
  const buckets = new Map<
    string,
    { capability: KiroCapability; effect: PermissionAction; patterns: Set<string> }
  >();
  for (const [category, rules] of Object.entries(
    honorAllToolsRestrictions({ permission: config.permission, toolLabel: "Kiro", logger }),
  )) {
    const searchCategory = category === "grep" || category === "glob";
    const capability =
      destination === "agent-config" && searchCategory
        ? "fs_read"
        : lookupOwn({ record: CANONICAL_TO_KIRO_CAPABILITY, key: category });
    if (capability === undefined) {
      if (destination === "permissions-yaml") {
        logger?.warn(
          `Kiro permissions.yaml has no capability for category: ${category}. Skipping.`,
        );
      }
      continue;
    }
    for (const [pattern, effect] of Object.entries(rules)) {
      // Kiro has no search-only capability. A search restriction becomes an
      // `fs_read` restriction (narrower, so safe); a search allow would widen
      // into a general read allow, so it stays in `toolsSettings` only.
      if (searchCategory && destination === "agent-config" && effect === "allow") {
        logger?.warn(
          `Kiro permissions: the ${category} allow rule for "${pattern}" is written only to toolsSettings.${category} (CLI 2.x); Kiro's capability-based permission engine has no search-only capability, and an fs_read allow would allow every read.`,
        );
        continue;
      }
      if (destination === "permissions-yaml") {
        warnOnWorkspaceRelativeFsPattern({ capability, category, pattern, logger });
      }
      const key = `${capability}\u0000${effect}`;
      const bucket = buckets.get(key) ?? { capability, effect, patterns: new Set<string>() };
      bucket.patterns.add(pattern);
      buckets.set(key, bucket);
    }
  }

  const result: KiroCapabilityRule[] = [];
  for (const { capability, effect, patterns } of buckets.values()) {
    if (patterns.has(CATCH_ALL_PATTERN)) {
      result.push({ capability, effect });
    }
    const match = [...patterns].filter((pattern) => pattern !== CATCH_ALL_PATTERN);
    if (match.length > 0) {
      result.push({ capability, match, effect });
    }
  }
  return result;
}

/**
 * Serialize the merged config. When the merge changes nothing, the existing
 * content is returned verbatim so a run with nothing to change never rewrites
 * the file (and never drops its YAML comments).
 */
function serializeKiroPermissions({
  next,
  parsed,
  existingContent,
}: {
  next: Record<string, unknown>;
  parsed: Record<string, unknown>;
  existingContent: string;
}): string {
  if (isDeepStrictEqual(next, parsed)) return existingContent;
  return Object.keys(next).length === 0 ? "" : dump(next);
}

/**
 * `~/.kiro/settings/permissions.yaml` applies to every workspace, so a relative
 * filesystem pattern such as `src/**` is not tied to the project it was written
 * for. Warn so the author can make it absolute, `~`-relative or `**`-prefixed.
 */
function warnOnWorkspaceRelativeFsPattern({
  capability,
  category,
  pattern,
  logger,
}: {
  capability: KiroCapability;
  category: string;
  pattern: string;
  logger?: Logger;
}): void {
  if (capability !== "fs_read" && capability !== "fs_write") return;
  if (pattern === CATCH_ALL_PATTERN || LOCATION_INDEPENDENT_FS_PATTERN.test(pattern)) return;
  logger?.warn(
    `Kiro permissions.yaml is user-level and applies to every workspace, but the ${category} pattern "${pattern}" is relative. Use an absolute, ~-relative or **-prefixed pattern to target a specific location.`,
  );
}

/**
 * Project-scope permissions for the `kiro-cli` / `kiro-ide` targets, written in
 * Kiro's universal (V2 + V3) agent-config format: the CLI 2.x `allowedTools` /
 * `toolsSettings` fields written by {@link KiroPermissions}, plus the
 * capability-based `permissions.rules` block that Kiro IDE 1.0 and CLI V3 read
 * (the same rule schema as `permissions.yaml`, scoped to the agent).
 *
 * Kiro's agent configuration reference says a CLI 2.x JSON profile that holds
 * `allowedTools` or `toolsSettings` without a `permissions` block "is skipped by
 * V3 until /upgrade-agent converts it", and since CLI 2.37 a V3 launch upgrades
 * such files in place (with a `.json.bak` backup). Writing both shapes makes the
 * file valid in both engines, so Kiro leaves it alone; the block is therefore
 * written even when it holds no rule.
 *
 * The rule mapping is the one {@link KiroCapabilityPermissions} uses, so `ask`
 * is written natively here (the V2 fields still withhold the allows it
 * overlaps). Rulesync owns the rules for the capabilities it maps (`shell`,
 * `fs_read`, `fs_write`, `web_fetch`, `web_search`) the same way it owns the
 * matching `toolsSettings` tables: they are replaced on every run. Rules for
 * other capabilities, rules with an `exclude` list, and every other key of the
 * `permissions` block are kept.
 *
 * @see https://kiro.dev/docs/custom-agents/configuration-reference/
 * @see https://kiro.dev/docs/cli/v3/upgrade-agent/
 */
export class KiroUniversalPermissions extends KiroPermissions {
  protected static override writesAskRules(): boolean {
    return true;
  }

  protected static override buildAdditionalPatch({
    config,
    existing,
    logger,
  }: {
    config: PermissionsConfig;
    existing: KiroAgent;
    logger?: Logger;
  }): Record<string, unknown> {
    const existingBlock = existing.permissions;
    if (existingBlock !== undefined && !isRecord(existingBlock)) {
      throw new Error(
        "Failed to merge Kiro agent config permissions: the existing 'permissions' field is not an object.",
      );
    }
    const existingRules = existingBlock?.rules;
    if (existingRules !== undefined && !Array.isArray(existingRules)) {
      throw new Error(
        "Failed to merge Kiro agent config permissions: the existing 'permissions.rules' field is not a list.",
      );
    }
    warnOnV2OnlyOverrides({ config, existing, logger });
    const generated = buildKiroCapabilityRules({ config, logger, destination: "agent-config" });
    const kept = keepExistingAgentRules({ existingRules: existingRules ?? [], generated, logger });
    return { permissions: { ...existingBlock, rules: [...kept, ...generated] } };
  }

  protected override amendImportedPermission({
    parsed,
    permission,
  }: {
    parsed: KiroAgent;
    permission: PermissionsConfig["permission"];
  }): void {
    const block = parsed.permissions;
    if (!isRecord(block) || !Array.isArray(block.rules)) return;
    // A `grep` / `glob` restriction is also written as an `fs_read` rule (see
    // `buildKiroCapabilityRules`); skip that copy so it does not come back as a
    // new `read` rule.
    const searchOnly = searchOnlyReadRestrictions(permission);
    const rules = block.rules.flatMap((rule) => {
      if (!isRecord(rule) || rule.capability !== "fs_read" || !isStringArray(rule.match)) {
        return [rule];
      }
      const match = rule.match.filter(
        (pattern) => !searchOnly.has(rulePatternKey(String(rule.effect), pattern)),
      );
      if (match.length === 0) return [];
      return [match.length === rule.match.length ? rule : { ...rule, match }];
    });
    foldKiroCapabilityRules({ rules, permission });
  }
}

/**
 * The (effect, pattern) pairs of `grep` / `glob` deny and ask rules that have
 * no matching `read` rule, keyed like {@link rulePatternKey}.
 */
function searchOnlyReadRestrictions(permission: PermissionsConfig["permission"]): Set<string> {
  const result = new Set<string>();
  const readRules = lookupOwn({ record: permission, key: "read" }) ?? {};
  for (const category of ["grep", "glob"]) {
    const rules = lookupOwn({ record: permission, key: category }) ?? {};
    for (const [pattern, action] of Object.entries(rules)) {
      if (action === "allow" || lookupOwn({ record: readRules, key: pattern }) === action) continue;
      result.add(rulePatternKey(action, pattern));
    }
  }
  return result;
}

// `kiro.toolsSettings` knobs that only Kiro CLI 2.x reads. CLI V3 and IDE 1.0
// ignore `toolsSettings`, and Kiro's own upgrade (which translates some of them)
// no longer runs once the file is universal.
const V2_ONLY_OVERRIDE_FIELDS: ReadonlyArray<readonly [string, string]> = [
  ["shell", "denyByDefault"],
  ["shell", "autoAllowReadonly"],
  ["web_fetch", "trusted"],
  ["web_fetch", "blocked"],
  ["aws", "allowedServices"],
  ["aws", "deniedServices"],
  ["aws", "autoAllowReadonly"],
];

/**
 * Warn about `kiro.toolsSettings` override fields that the V3 engine does not
 * read. They have no faithful capability rule (`denyByDefault` denies only the
 * commands an allow list leaves out, which deny-overrides cannot express; the
 * `web_fetch` lists are host regexes; V3 has no AWS tool), so they are not
 * translated.
 */
function warnOnV2OnlyOverrides({
  config,
  existing,
  logger,
}: {
  config: PermissionsConfig;
  existing: KiroAgent;
  logger?: Logger;
}): void {
  // Both the override and the existing file's `toolsSettings` (whose
  // non-canonical knobs survive regeneration) are checked.
  const sources = [config.kiro?.toolsSettings, existing.toolsSettings].filter(isRecord);
  const found = V2_ONLY_OVERRIDE_FIELDS.filter(([tool, field]) =>
    sources.some((toolsSettings) => {
      const settings = lookupOwn({ record: toolsSettings, key: tool });
      return isRecord(settings) && lookupOwn({ record: settings, key: field }) !== undefined;
    }),
  ).map(([tool, field]) => `${tool}.${field}`);
  // A `grep` / `glob` table is regenerated only when the canonical block has
  // that category; otherwise the existing table is kept as-is and never written
  // to permissions.rules.
  for (const category of ["grep", "glob"]) {
    if (lookupOwn({ record: config.permission, key: category }) !== undefined) continue;
    const table = isRecord(existing.toolsSettings)
      ? lookupOwn({ record: existing.toolsSettings, key: category })
      : undefined;
    const denied = isRecord(table) ? lookupOwn({ record: table, key: "deniedPaths" }) : undefined;
    if (Array.isArray(denied) && denied.length > 0) found.push(`${category}.deniedPaths`);
  }
  if (found.length === 0) return;
  logger?.warn(
    `Kiro permissions: toolsSettings ${found.join(", ")} ${found.length === 1 ? "is" : "are"} read only by Kiro CLI 2.x; Kiro IDE 1.0 and CLI V3 read permissions.rules instead, where ${found.length === 1 ? "it has" : "they have"} no equivalent. Express the restriction as canonical rules in .rulesync/permissions.json (for example a webfetch or bash deny) so both engines enforce it (a search deny becomes an fs_read deny).`,
  );
}

/**
 * The existing agent-config rules to keep next to the generated ones. Rules
 * rulesync does not map (other capabilities, `exclude` lists, malformed
 * entries) are kept verbatim. For the mapped capabilities, rulesync owns the
 * rules like it owns the matching `toolsSettings` tables, with one exception
 * so a run never loosens the agent: a `deny` / `ask` entry it does not generate
 * again (a rule added by hand or by Kiro) is kept, with a warning. Every other
 * entry (an allow, or an exact repeat of a generated rule) is dropped.
 */
function keepExistingAgentRules({
  existingRules,
  generated,
  logger,
}: {
  existingRules: readonly unknown[];
  generated: readonly KiroCapabilityRule[];
  logger?: Logger;
}): unknown[] {
  const emitted = new Set<string>();
  for (const rule of generated) {
    for (const pattern of rule.match ?? [CATCH_ALL_PATTERN]) {
      emitted.add(`${rule.effect}\u0000${rulePatternKey(rule.capability, pattern)}`);
    }
  }
  const kept: unknown[] = [];
  const keptEntries: string[] = [];
  for (const rule of existingRules) {
    // A rule rulesync cannot read back (a malformed or empty `match`, an effect
    // other than allow / ask / deny such as `evaluate`) is kept verbatim rather
    // than reinterpreted or dropped, as the global permissions.yaml merge does.
    if (
      !isImportableRule(rule) ||
      !isRecord(rule) ||
      !isPermissionAction(rule.effect) ||
      (rule.match !== undefined && (!isStringArray(rule.match) || rule.match.length === 0))
    ) {
      kept.push(rule);
      continue;
    }
    if (rule.effect !== "deny" && rule.effect !== "ask") continue;
    const capability = String(rule.capability);
    const patterns = isStringArray(rule.match) ? rule.match : [CATCH_ALL_PATTERN];
    const remaining = patterns.filter(
      (pattern) => !emitted.has(`${rule.effect}\u0000${rulePatternKey(capability, pattern)}`),
    );
    if (remaining.length === 0) continue;
    kept.push(rule.match === undefined ? rule : { ...rule, match: remaining });
    keptEntries.push(
      ...remaining.map((pattern) => `${capability} ${pattern} (${String(rule.effect)})`),
    );
  }
  if (keptEntries.length > 0) {
    logger?.warn(
      `Kiro agent config .kiro/agents/default.json keeps existing permissions.rules entries that .rulesync/permissions.json does not generate, so they are not loosened: ${keptEntries.join(", ")}. Delete them by hand if they are stale.`,
    );
  }
  return kept;
}

/**
 * Permissions factory for the `kiro-cli` / `kiro-ide` targets: project scope
 * writes the universal agent config `.kiro/agents/default.json`
 * ({@link KiroUniversalPermissions}), global scope writes
 * `~/.kiro/settings/permissions.yaml` ({@link KiroCapabilityPermissions}, or
 * {@link KiroCliCapabilityPermissions}, which follows `KIRO_HOME`). In both
 * scopes the `kiro.sandbox` override goes to `sandbox.json` (see
 * `kiro-sandbox.ts`), which is read back beside the main file on import. The
 * deprecated `kiro` alias stays on the V2-only {@link KiroPermissions}.
 */
function createKiroScopedPermissions({
  capability,
  toolTarget,
}: {
  capability: typeof KiroCapabilityPermissions;
  toolTarget: ToolTarget;
}) {
  return {
    getSettablePaths(options: { global?: boolean } = {}): ToolPermissionsSettablePaths {
      return options.global
        ? capability.getSettablePaths(options)
        : KiroUniversalPermissions.getSettablePaths(options);
    },
    async fromFile(params: ToolPermissionsFromFileParams): Promise<ToolPermissions> {
      const permissions = params.global
        ? await capability.fromFile(params)
        : await KiroUniversalPermissions.fromFile(params);
      permissions.importedSandbox = await readKiroSandboxForImport({
        outputRoot: params.outputRoot ?? process.cwd(),
        global: params.global ?? false,
        toolTarget,
        logger: params.logger,
      });
      return permissions;
    },
    async getAuxiliaryFiles(params: ToolPermissionsAuxiliaryFilesParams): Promise<ToolFile[]> {
      const sandboxFile = await createKiroSandboxFile({ ...params, toolTarget });
      return sandboxFile === null ? [] : [sandboxFile];
    },
    fromRulesyncPermissions(
      params: ToolPermissionsFromRulesyncPermissionsParams,
    ): Promise<ToolPermissions> {
      return params.global
        ? capability.fromRulesyncPermissions(params)
        : KiroUniversalPermissions.fromRulesyncPermissions(params);
    },
    // Both files fold `edit` into `write` the same way.
    importedCategoryScope: kiroImportedCategoryScope,
  };
}

/** {@link createKiroScopedPermissions} for the `kiro-ide` target. */
export const KiroScopedPermissions = createKiroScopedPermissions({
  capability: KiroCapabilityPermissions,
  toolTarget: "kiro-ide",
});

/** {@link createKiroScopedPermissions} for the `kiro-cli` target. */
export const KiroCliScopedPermissions = createKiroScopedPermissions({
  capability: KiroCliCapabilityPermissions,
  toolTarget: "kiro-cli",
});
