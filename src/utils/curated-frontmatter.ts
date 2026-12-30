import { uniq } from "./array.js";
import { isRecord } from "./type-guards.js";
import * as v from "./valibot.js";

/**
 * The frontmatter fields a rule, command, subagent or skill fetched from a declared
 * source keeps. Only the canonical, tool-neutral fields of the rulesync schema are
 * listed: none of them grants tools, permissions, hooks or MCP servers.
 *
 * Every tool section (`claudecode`, `codexcli`, `kiro`, `opencode`, ...) is
 * dropped as a whole. The tool adapters copy those sections into the
 * generated files, and each tool has its own keys that run code or act
 * without asking (`permissionMode`, `hooks`, `mcpServers`, `allowed-tools`,
 * Kiro `toolsSettings`, Codex `notify` or `sandbox_mode`, OpenCode
 * `permission` / `tools`, ...), so no list of forbidden keys can keep up.
 */
export const CURATED_RULE_FRONTMATTER_KEYS = [
  "root",
  "localRoot",
  "targets",
  "description",
  "globs",
  // Not a tool's settings: `agentsmd.subprojectPath` is the directory every tool
  // that reads nested `AGENTS.md` files places the rule in.
  "agentsmd",
] as const;
/**
 * The keys that decide, in a tool section, which files or requests a rule applies to,
 * or whether it applies at all. A fetched rule that loses one may apply everywhere.
 */
const RULE_SCOPE_KEYS: readonly string[] = [
  "paths",
  "globs",
  "alwaysApply",
  "enabled",
  "disabled",
  "trigger",
  "channel",
  "inclusion",
  "fileMatchPattern",
  "excludeAgent",
  "glob",
  "regex",
];

/** The same for keys that mean something else, or could, in another tool's section. */
const RULE_SCOPE_KEYS_BY_SECTION: Readonly<Record<string, readonly string[]>> = {
  aiassistant: ["apply"],
  augmentcode: ["type"],
  omp: ["modelInstructions"],
  roo: ["mode"],
  takt: ["facet"],
};

/** The values of the keys above that do not narrow a rule, so that losing one widens nothing. */
const UNSCOPED_VALUES: Readonly<Record<string, unknown>> = {
  type: "always_apply",
  apply: "always",
  facet: "policies",
};

/** The scope keys below the dropped sections, as `section.key`. */
export function listDroppedRuleScopeKeys(params: {
  frontmatter: Record<string, unknown>;
  droppedKeys: readonly string[];
}): string[] {
  return params.droppedKeys.flatMap((section) => {
    const value = params.frontmatter[section];
    const sectionKeys = Object.hasOwn(RULE_SCOPE_KEYS_BY_SECTION, section)
      ? (RULE_SCOPE_KEYS_BY_SECTION[section] ?? [])
      : [];
    return isRecord(value)
      ? [...RULE_SCOPE_KEYS, ...sectionKeys]
          .filter((key) => Object.hasOwn(value, key) && value[key] !== UNSCOPED_VALUES[key])
          .map((key) => `${section}.${key}`)
      : [];
  });
}

export const CURATED_COMMAND_FRONTMATTER_KEYS = ["targets", "description"] as const;
export const CURATED_SUBAGENT_FRONTMATTER_KEYS = ["targets", "name", "description"] as const;
/**
 * A skill also keeps the root invocation flags (`disable-model-invocation`,
 * `user-invocable`) and `paths`, which only narrow when the skill is loaded, and the Agent
 * Skills packaging fields (`license`, `compatibility`, `metadata`). Inside
 * `metadata`, the tool blocks listed in `CURATED_SKILL_DROPPED_METADATA_KEYS`
 * are dropped, since they gate or install things rather than describe the
 * skill.
 */
export const CURATED_SKILL_FRONTMATTER_KEYS = [
  "targets",
  "name",
  "description",
  "disable-model-invocation",
  "user-invocable",
  "paths",
  "license",
  "compatibility",
  "metadata",
] as const;

/**
 * The fields of a fetched skill that are not dropped when their value is
 * invalid: the skill is left out instead. It has no name or description without
 * the first two, and the others only narrow it: dropping one would offer the
 * skill to every tool or file, or let the model or the user invoke it, where
 * its author meant to say otherwise.
 */
export const CURATED_SKILL_ESSENTIAL_KEYS: readonly string[] = [
  "name",
  "description",
  "targets",
  "disable-model-invocation",
  "user-invocable",
  "paths",
];

/**
 * `metadata` keys a tool reads as configuration: OpenClaw's `metadata.openclaw`
 * (`install`, `always`, `requires`, ...) and Hermes Agent's `metadata.hermes`
 * (`requires_toolsets`, ...). A skill fetched from a source loses them.
 */
export const CURATED_SKILL_DROPPED_METADATA_KEYS = ["openclaw", "hermes"] as const;

/**
 * Keep only `allowedKeys` of a frontmatter object. Returns a new frontmatter
 * and the names of the dropped top-level keys, in input order.
 */
export function keepCuratedFrontmatterKeys<T extends Record<string, unknown>>(params: {
  frontmatter: T;
  allowedKeys: readonly string[];
}): { frontmatter: T; droppedKeys: string[] } {
  const { frontmatter, allowedKeys } = params;
  const kept: Record<string, unknown> = {};
  const droppedKeys: string[] = [];
  for (const [key, value] of Object.entries(frontmatter)) {
    if (allowedKeys.includes(key)) {
      kept[key] = value;
    } else {
      droppedKeys.push(key);
    }
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- only keys were removed; the required fields are allowed
  return { frontmatter: kept as T, droppedKeys };
}

/**
 * The top-level fields of `frontmatter` that `schema` refuses, missing ones
 * included, with the reason.
 */
export function findInvalidFrontmatterKeys(params: {
  frontmatter: Record<string, unknown>;
  schema: v.GenericSchema;
}): { invalidKeys: string[]; reason: string } {
  const result = v.safeParse(params.schema, params.frontmatter);
  return result.success
    ? { invalidKeys: [], reason: "" }
    : {
        invalidKeys: uniq(result.error.issues.map(({ path }) => String(path[0]))),
        reason: result.error.message,
      };
}
