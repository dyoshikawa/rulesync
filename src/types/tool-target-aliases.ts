import { fallbackLogger, type Logger, warnOnceWithFallback } from "../utils/logger.js";
import { isPrototypePollutionKey } from "../utils/prototype-pollution.js";
import { claimWarnOncePerScope } from "../utils/warned-once.js";

/**
 * Deprecated tool target names that are still accepted for backward
 * compatibility, mapped to the target that replaced them. Each alias is
 * rewritten to its replacement wherever a target name is read (the CLI
 * `--targets` / `--from` / `--to` flags, `rulesync.jsonc`, the `targets`
 * frontmatter of rulesync files, and the tool-scoped blocks such as
 * `{ "grokcli": { ... } }`), with a one-time deprecation warning.
 *
 * - `grokcli` → `grokbuild`: xAI ships the tool as Grok Build.
 */
export const DEPRECATED_TOOL_TARGET_ALIASES = {
  grokcli: "grokbuild",
} as const;

export type DeprecatedToolTargetAlias = keyof typeof DEPRECATED_TOOL_TARGET_ALIASES;

export const DEPRECATED_TOOL_TARGET_ALIAS_NAMES = Object.keys(DEPRECATED_TOOL_TARGET_ALIASES) as [
  DeprecatedToolTargetAlias,
  ...DeprecatedToolTargetAlias[],
];

/**
 * `T` with its deprecated aliases replaced by the targets that replaced them.
 * A plain `string` stays `string`.
 */
export type WithoutDeprecatedToolTargetAliases<T extends string> =
  | Exclude<T, DeprecatedToolTargetAlias>
  | (T extends DeprecatedToolTargetAlias ? (typeof DEPRECATED_TOOL_TARGET_ALIASES)[T] : never);

export function isDeprecatedToolTargetAlias(name: string): name is DeprecatedToolTargetAlias {
  return Object.prototype.hasOwnProperty.call(DEPRECATED_TOOL_TARGET_ALIASES, name);
}

function warnDeprecatedToolTargetAlias({
  alias,
  logger,
}: {
  alias: DeprecatedToolTargetAlias;
  logger?: Logger;
}): void {
  // Like `warnOnceWithFallback`, a silent logger does not spend the report: a
  // long-lived process (the MCP server) reads with silent loggers, and would
  // otherwise never tell a later, reporting run.
  const destination = logger ?? fallbackLogger;
  if (destination.silent && !destination.reportsWhileSilent) return;
  // Once per scope rather than per run: the configuration is resolved before
  // `generate` resets the run's warnings, and the sources may name the alias too.
  const message = `The '${alias}' target is deprecated and will be removed in a future major version. Use '${DEPRECATED_TOOL_TARGET_ALIASES[alias]}' instead.`;
  if (!claimWarnOncePerScope(message)) return;
  destination.warn(message);
}

/**
 * Return the target that replaced `name` when it is a deprecated alias (and
 * warn once), otherwise `name` unchanged.
 */
export function resolveToolTargetAlias<T extends string>({
  name,
  logger,
}: {
  name: T;
  logger?: Logger;
}): WithoutDeprecatedToolTargetAliases<T> {
  if (!isDeprecatedToolTargetAlias(name)) return name as WithoutDeprecatedToolTargetAliases<T>;
  warnDeprecatedToolTargetAlias({ alias: name, logger });
  return DEPRECATED_TOOL_TARGET_ALIASES[name] as WithoutDeprecatedToolTargetAliases<T>;
}

/**
 * Rewrite deprecated aliases in a list of target names, dropping the entries
 * that become duplicates (`["grokcli", "grokbuild"]` → `["grokbuild"]`).
 */
export function resolveToolTargetAliasesInList<T extends string>({
  names,
  logger,
}: {
  names: readonly T[];
  logger?: Logger;
}): WithoutDeprecatedToolTargetAliases<T>[] {
  if (!names.some((name) => isDeprecatedToolTargetAlias(name))) {
    return [...names] as WithoutDeprecatedToolTargetAliases<T>[];
  }
  return [...new Set(names.map((name) => resolveToolTargetAlias({ name, logger })))];
}

/**
 * Rewrite deprecated aliases among the keys of a record keyed by target name.
 * When both an alias and its replacement are present, the replacement's value
 * wins and the alias entry is dropped with a warning.
 */
export function resolveToolTargetAliasesInKeys<V>({
  record,
  label,
  logger,
}: {
  record: Readonly<Record<string, V>>;
  label: string;
  logger?: Logger;
}): Record<string, V> {
  const keys = Object.keys(record);
  if (!keys.some((key) => isDeprecatedToolTargetAlias(key))) return { ...record };
  const result: Record<string, V> = {};
  for (const key of keys) {
    // An own `__proto__` key would replace the result's prototype on
    // assignment; the spread above copies it as data, but this loop would not.
    if (!isDeprecatedToolTargetAlias(key) && !isPrototypePollutionKey(key)) {
      result[key] = record[key] as V;
    }
  }
  for (const key of keys) {
    if (!isDeprecatedToolTargetAlias(key)) continue;
    const replacement = resolveToolTargetAlias({ name: key, logger });
    if (Object.prototype.hasOwnProperty.call(result, replacement)) {
      warnOnceWithFallback(
        logger,
        `Both '${key}' and '${replacement}' are set in ${label}; the deprecated '${key}' entry is ignored.`,
      );
      continue;
    }
    result[replacement] = record[key] as V;
  }
  return result;
}

/**
 * Rewrite deprecated aliases among the top-level tool-scoped block keys of a
 * parsed rulesync source (`{ "grokcli": { ... } }` in `mcp.jsonc`,
 * `hooks.jsonc` or `permissions.jsonc`, or in a skill's frontmatter). Values
 * that are not plain objects are returned unchanged for the schema to reject.
 */
export function resolveToolTargetAliasesInBlocks({
  value,
  label,
  logger,
}: {
  value: unknown;
  label: string;
  logger?: Logger;
}): unknown {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
  return resolveToolTargetAliasesInKeys({
    // The guard above narrows `value` to a non-array object.
    record: value as Record<string, unknown>,
    label,
    logger,
  });
}
