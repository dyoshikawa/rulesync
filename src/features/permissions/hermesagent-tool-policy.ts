import { createHash } from "node:crypto";

import {
  isPermissionAction,
  type PermissionAction,
  type PermissionsConfig,
} from "../../types/permissions.js";
import { uniq } from "../../utils/array.js";
import { type Logger, warnWithFallback } from "../../utils/logger.js";
import { getOrCreateOwn, lookupOwn } from "../../utils/own-lookup.js";
import { isPrototypePollutionKey } from "../../utils/prototype-pollution.js";
import { isRecord, toRecord } from "../../utils/type-guards.js";
import { CATCH_ALL_PATTERN, MCP_CATEGORY_PREFIX } from "./shell-command-categories.js";
import { isStricterAction, PERMISSION_ACTION_PRIORITY } from "./single-action-collapse.js";

/**
 * Hermes Agent's `approvals.tools` (v1.1.0+): a mapping of tool name or glob,
 * optionally narrowed to one argument, to `allow` / `ask` / `deny`. The
 * strictest matching rule decides, and `ask` and `deny` hold in yolo mode too.
 * A value or rule Hermes cannot read blocks EVERY tool call, so nothing invalid
 * may be written. Releases before v1.1.0 never read the key.
 *
 * The mapping is shared with the user, so three owners meet in it: the rows
 * derived from the canonical rules, the rows of the `hermes.approvals.tools`
 * override, and the rows written by hand in `config.yaml`. rulesync owns the
 * first two and records what it wrote in {@link ToolPolicyRecord}; every other
 * row is the user's and is never removed or loosened.
 * @see https://github.com/NousResearch/hermes-agent/blob/v1.1.1/approval/tool_policy.py
 */
type ToolPolicy = Record<string, PermissionAction>;

type CanonicalPermission = PermissionsConfig["permission"];

/** The Hermes tool that serves each canonical category. */
const CATEGORY_TO_TOOL: Readonly<Record<string, string>> = {
  read: "read_file",
  write: "write_file",
  edit: "patch",
  grep: "search_files",
  glob: "search_files",
  websearch: "web_search",
};

const MCP_CATEGORY = "mcp";
const MCP_NAME_SEPARATOR = "__";

/** Upstream's limit on a registered MCP tool name, and the hash it shortens with. */
const MCP_TOOL_NAME_MAX_LENGTH = 64;
const MCP_TOOL_NAME_HASH_LENGTH = 8;
/** How much of a name over the limit survives in front of `_<hash>`. */
const MCP_TOOL_NAME_KEPT_LENGTH = MCP_TOOL_NAME_MAX_LENGTH - MCP_TOOL_NAME_HASH_LENGTH - 1;

/** Whether `approvals.tools` can carry a whole-tool rule of this category. */
export function hasToolPolicyMapping(category: string): boolean {
  return (
    category === MCP_CATEGORY ||
    category.startsWith(MCP_CATEGORY_PREFIX) ||
    Object.hasOwn(CATEGORY_TO_TOOL, category)
  );
}

/**
 * A glob whose literal start is longer than what a cut name keeps would miss
 * every cut name, so it is shortened to that part: it then matches at least as
 * much. A literal behind a wildcard cannot be saved this way, since the cut
 * drops the end of the name.
 */
function reachCutNames(glob: string): string {
  return glob.search(/[*?]/) > MCP_TOOL_NAME_KEPT_LENGTH
    ? `${glob.slice(0, MCP_TOOL_NAME_KEPT_LENGTH)}*`
    : glob;
}

/**
 * The rule names for an MCP name glob (`<server>`, `<server>__<tool>`, or
 * either with wildcards). Hermes registers a tool under a sanitized name (every
 * character outside `[A-Za-z0-9_]` becomes `_`, and a name over 64 characters
 * is cut and given a hash), so the rule has to spell that name or it would
 * match nothing. A `[...]` class becomes `?`, which can only match more.
 * @see https://github.com/NousResearch/hermes-agent/blob/v1.1.1/tools/mcp/schema.py — `mcp_prefixed_tool_name`
 */
function mcpGlobToRuleNames(glob: string): string[] {
  if (glob === "") return [];
  const name = `${MCP_CATEGORY_PREFIX}${glob
    .replaceAll(/\[[^\]]+\]/gu, "?")
    .replaceAll(/[^A-Za-z0-9_*?]/gu, "_")}`;
  if (glob.endsWith(MCP_NAME_SEPARATOR)) return [reachCutNames(`${name}*`)];
  if (!glob.includes(MCP_NAME_SEPARATOR)) {
    // A whole server. A trailing `*` already reaches its tools, and any other
    // wildcard may also match a full `<server>__<tool>` name.
    if (glob.endsWith("*")) return [reachCutNames(name)];
    const wholeServer = reachCutNames(`${name}${MCP_NAME_SEPARATOR}*`);
    return /[*?]/.test(name) ? uniq([reachCutNames(name), wholeServer]) : [wholeServer];
  }
  if (/[*?]/.test(name)) return [reachCutNames(name)];
  if (name.length <= MCP_TOOL_NAME_MAX_LENGTH) return [name];
  const suffix = `_${createHash("sha256").update(name).digest("hex").slice(0, MCP_TOOL_NAME_HASH_LENGTH)}`;
  return [`${name.slice(0, MCP_TOOL_NAME_KEPT_LENGTH)}${suffix}`];
}

/**
 * The `approvals.tools` rules a canonical rule becomes, or none when it has no
 * spelling there: a category without a Hermes tool, or a pattern that narrows
 * the tool. Hermes could match a narrower pattern against one raw argument, but
 * a `path` may arrive relative or absolute, so such a deny would only seem to
 * hold.
 */
export function toToolPolicyRules(category: string, pattern: string): string[] {
  // A pattern of the bare `mcp` category names a server or tool, not arguments.
  if (category === MCP_CATEGORY) return mcpGlobToRuleNames(pattern);
  if (pattern !== CATCH_ALL_PATTERN) return [];
  if (category.startsWith(MCP_CATEGORY_PREFIX)) {
    return mcpGlobToRuleNames(category.slice(MCP_CATEGORY_PREFIX.length));
  }
  const tool = lookupOwn({ record: CATEGORY_TO_TOOL, key: category });
  return tool === undefined ? [] : [tool];
}

/** The canonical categories whose `*` rule says exactly what a rule name says. */
function toCanonicalCategories(rule: string): string[] {
  const categories = Object.keys(CATEGORY_TO_TOOL).filter(
    (category) => CATEGORY_TO_TOOL[category] === rule,
  );
  if (categories.length > 0) return categories;
  if (!rule.startsWith(MCP_CATEGORY_PREFIX)) return [];
  const names = toToolPolicyRules(rule, CATCH_ALL_PATTERN);
  return names.length === 1 && names[0] === rule ? [rule] : [];
}

type RestrictingRule = {
  category: string;
  pattern: string;
  action: PermissionAction;
  rules: string[];
};

/** The canonical `deny` and `ask` rules `approvals.tools` can carry. */
function collectMappedRestrictions(permission: CanonicalPermission): RestrictingRule[] {
  return Object.entries(permission).flatMap(([category, patterns]) =>
    Object.entries(patterns)
      .filter(([, action]) => action !== "allow")
      .map(([pattern, action]) => ({
        category,
        pattern,
        action,
        rules: toToolPolicyRules(category, pattern),
      }))
      .filter(({ rules }) => rules.length > 0),
  );
}

function addStrictest({
  policy,
  rules,
  action,
}: {
  policy: ToolPolicy;
  rules: readonly string[];
  action: PermissionAction;
}): void {
  for (const rule of rules) {
    if (isStricterAction({ action, existing: lookupOwn({ record: policy, key: rule }) })) {
      policy[rule] = action;
    }
  }
}

/** A verb the way Hermes reads it: trimmed and in any case. */
function parseVerb(value: unknown): PermissionAction | undefined {
  if (typeof value !== "string") return undefined;
  const verb = value.trim().toLowerCase();
  return isPermissionAction(verb) ? verb : undefined;
}

/** A trimmed `tool(argument=glob)`, upstream's `_TARGETED`. */
const TARGETED_RULE = /^[^()=]+\([A-Za-z_]\w*=.*\)$/;

/**
 * Names Hermes' YAML 1.1 loader reads as a boolean, null, number or date where
 * the YAML 1.2 writer used here leaves them unquoted. A non-text rule blocks
 * every call.
 */
const NON_TEXT_YAML_1_1_KEY = /^(?:yes|no|on|off|true|false|null|~|=|<<|[-+.:_\d]+)$/i;

/** Why Hermes would refuse a row (and with it every tool call), or `undefined`. */
function describeInvalidRow(rule: string, value: unknown): string | undefined {
  const text = rule.trim();
  if (text === "" || NON_TEXT_YAML_1_1_KEY.test(text)) return "the rule is not a tool name";
  if (/[()]/.test(text) && !TARGETED_RULE.test(text)) {
    return "the rule is neither 'tool' nor 'tool(argument=glob)'";
  }
  return parseVerb(value) === undefined ? "the value is not allow, ask or deny" : undefined;
}

/** The stricter of two raw values; one Hermes cannot read blocks, so it outranks a verb. */
function stricterValue(current: unknown, next: PermissionAction): unknown {
  const verb = parseVerb(current);
  return verb !== undefined && isStricterAction({ action: next, existing: verb }) ? next : current;
}

/**
 * Build the rows rulesync writes: the canonical whole-tool `deny` and `ask`
 * rules, then the `hermes.approvals.tools` override. Where both name a tool the
 * stricter one is written, which is also what Hermes would decide between two
 * matching rules. Canonical `allow` rules are left out: a tool without a rule
 * is allowed already.
 *
 * @throws when the override holds something Hermes cannot read.
 */
export function buildToolPolicy({
  permission,
  override,
  logger,
}: {
  permission: CanonicalPermission;
  override: unknown;
  logger?: Logger | undefined;
}): ToolPolicy {
  const policy: ToolPolicy = {};
  for (const { action, rules } of collectMappedRestrictions(permission)) {
    addStrictest({ policy, rules, action });
  }
  warnAboutFileWriteGap({ policy, logger });

  if (override === undefined || override === null) return policy;
  if (!isRecord(override)) {
    throw new Error(
      "'hermes.approvals.tools' in the permissions source must be an object of tool rules: " +
        "Hermes Agent blocks every tool call when it cannot read approvals.tools.",
    );
  }
  for (const [rule, value] of Object.entries(override)) {
    if (isPrototypePollutionKey(rule)) continue;
    const problem = describeInvalidRow(rule, value);
    const action = parseVerb(value);
    if (problem !== undefined || action === undefined) {
      throw new Error(
        `'hermes.approvals.tools' in the permissions source has an invalid entry ` +
          `${JSON.stringify(rule)}: ${problem}. Hermes Agent blocks every tool call when it ` +
          `cannot read one entry of approvals.tools.`,
      );
    }
    const canonical = lookupOwn({ record: policy, key: rule });
    if (canonical !== undefined && isStricterAction({ action: canonical, existing: action })) {
      warnWithFallback(
        logger,
        `Hermes Agent's approvals.tools keeps '${rule}: ${canonical}' from the permission rules: ` +
          `the '${action}' under hermes.approvals.tools is looser and was not written.`,
      );
      continue;
    }
    policy[rule] = action;
  }
  return policy;
}

/**
 * `write` and `edit` stay two rules, one tool each, but either Hermes tool can
 * do part of the other's work, so a restriction on one alone is reported.
 */
function warnAboutFileWriteGap({
  policy,
  logger,
}: {
  policy: ToolPolicy;
  logger?: Logger | undefined;
}): void {
  const write = policy.write_file ?? "allow";
  const patch = policy.patch ?? "allow";
  if (write === patch) return;
  const isWriteStricter = PERMISSION_ACTION_PRIORITY[write] > PERMISSION_ACTION_PRIORITY[patch];
  warnWithFallback(
    logger,
    isWriteStricter
      ? `Hermes Agent's 'patch' tool can create files too, so the 'write' ${write} rule does not ` +
          `cover every new file; add an 'edit' '*' ${write} rule to cover it.`
      : `Hermes Agent's 'write_file' tool can replace existing files, so the 'edit' ${patch} rule ` +
          `does not cover every change; add a 'write' '*' ${patch} rule to cover it.`,
  );
}

/** The key of {@link ToolPolicyRecord} inside the `permissions.rulesync` block. */
export const TOOL_POLICY_RECORD_KEY = "approvals_tools";

/**
 * What the last generate did to `approvals.tools`, kept in the
 * `permissions.rulesync` block: the rows it `written`, and the user's own value
 * where such a row `replaced` one. A row that still holds its written value is
 * rulesync's to change or remove (back to the replaced value, if any); a row
 * edited since, or never written by rulesync, is the user's.
 */
type ToolPolicyRecord = {
  written: Record<string, unknown>;
  replaced: Record<string, unknown>;
  /** Whether a record was found, i.e. canonical rules were written as rows. */
  isRecorded: boolean;
};

function overrideToolsOf(hermes: unknown): Record<string, unknown> {
  return toRecord(toRecord(toRecord(hermes).approvals).tools);
}

function readToolPolicyRecord(config: Record<string, unknown>): ToolPolicyRecord {
  const provenance = toRecord(toRecord(config.permissions).rulesync);
  const recorded = provenance[TOOL_POLICY_RECORD_KEY];
  if (isRecord(recorded)) {
    return {
      written: toRecord(recorded.written),
      replaced: toRecord(recorded.replaced),
      isRecorded: true,
    };
  }
  // Written before the record existed: only override rows reached the file then.
  return { written: overrideToolsOf(provenance.hermes), replaced: {}, isRecorded: false };
}

function isUnchangedRow({
  rows,
  record,
  rule,
}: {
  rows: Record<string, unknown>;
  record: ToolPolicyRecord;
  rule: string;
}): boolean {
  return (
    Object.hasOwn(rows, rule) &&
    Object.hasOwn(record.written, rule) &&
    rows[rule] === record.written[rule]
  );
}

/**
 * Merge the rows rulesync writes into the `approvals.tools` of an existing
 * `config.yaml`. `tools` is a patch for the deep merge: a row to remove is
 * `undefined`, as is the whole mapping once no row is left. `tools` is `null`
 * when there is nothing to change, which includes a mapping Hermes cannot read
 * (a list, a string): it blocks every call, and it is the user's to repair.
 */
export function mergeToolPolicy({
  existing,
  policy,
}: {
  existing: Record<string, unknown>;
  policy: Record<string, unknown>;
}): {
  tools: { patch: Record<string, unknown> | undefined } | null;
  record: Pick<ToolPolicyRecord, "written" | "replaced">;
  /** The rules whose user row is stricter than what rulesync would write. */
  stricterUserRules: string[];
} {
  const existingTools = toRecord(existing.approvals).tools;
  const written: Record<string, unknown> = {};
  const replaced: Record<string, unknown> = {};
  const stricterUserRules: string[] = [];
  if (existingTools !== undefined && existingTools !== null && !isRecord(existingTools)) {
    return { tools: null, record: { written, replaced }, stricterUserRules };
  }

  const rows = toRecord(existingTools);
  if (Object.keys(rows).length === 0 && Object.keys(policy).length === 0) {
    return { tools: null, record: { written, replaced }, stricterUserRules };
  }
  const record = readToolPolicyRecord(existing);
  const patch: Record<string, unknown> = {};
  let hasRows = false;
  for (const rule of new Set([...Object.keys(rows), ...Object.keys(policy)])) {
    if (isPrototypePollutionKey(rule)) continue;
    // The row without rulesync: its own rows give way to what they replaced.
    const source = isUnchangedRow({ rows, record, rule }) ? record.replaced : rows;
    const isUserRow = Object.hasOwn(source, rule);
    const action = parseVerb(lookupOwn({ record: policy, key: rule }));
    if (action !== undefined) {
      patch[rule] = isUserRow ? stricterValue(source[rule], action) : action;
      written[rule] = patch[rule];
      if (isUserRow) replaced[rule] = source[rule];
      const userAction = parseVerb(patch[rule]);
      if (userAction !== undefined && userAction !== action) stricterUserRules.push(rule);
    } else {
      patch[rule] = isUserRow ? source[rule] : undefined;
    }
    hasRows ||= action !== undefined || isUserRow;
  }
  return {
    tools: { patch: hasRows ? patch : undefined },
    record: { written, replaced },
    stricterUserRules,
  };
}

/** The warning for an `approvals.tools` in which Hermes cannot read something. */
export function describeUnreadableToolPolicy(config: Record<string, unknown>): string | undefined {
  const { tools } = toRecord(config.approvals);
  if (tools === undefined || tools === null) return undefined;
  const consequence = "Hermes Agent v1.1.0+ blocks every tool call until it is fixed";
  if (!isRecord(tools)) {
    return `approvals.tools is not a mapping of tool rules, so it was left as it is; ${consequence}.`;
  }
  const problems = Object.entries(tools).flatMap(([rule, value]) => {
    const problem = describeInvalidRow(rule, value);
    return problem === undefined ? [] : [`${JSON.stringify(rule)} (${problem})`];
  });
  return problems.length === 0
    ? undefined
    : `approvals.tools has entries Hermes cannot read: ${problems.join(", ")}; ${consequence}.`;
}

/**
 * Bring the canonical rules in line with the rows they were written to, editing
 * `permission` in place.
 */
function followEditedRows({
  permission,
  rows,
  record,
}: {
  permission: Record<string, Record<string, PermissionAction>>;
  rows: Record<string, unknown>;
  record: ToolPolicyRecord;
}): { canonicalActions: ToolPolicy; followedRows: ReadonlySet<string> } {
  // The strictest canonical action behind each row, once the stale rules are out.
  const canonicalActions: ToolPolicy = {};
  // The changed rows such a rule now follows.
  const followedRows = new Set<string>();
  for (const { category, pattern, action, rules } of collectMappedRestrictions(permission)) {
    const wasWritten =
      record.isRecorded && rules.every((rule) => Object.hasOwn(record.written, rule));
    if (!wasWritten || rules.every((rule) => isUnchangedRow({ rows, record, rule }))) {
      addStrictest({ policy: canonicalActions, rules, action });
      continue;
    }
    const [edited, ...others] = uniq(
      rules.map((rule) => parseVerb(lookupOwn({ record: rows, key: rule }))),
    );
    const patterns = permission[category];
    if (patterns === undefined) continue;
    if (edited === undefined || edited === "allow" || others.length > 0) {
      delete patterns[pattern];
      continue;
    }
    // Kept under its own category: the row spells the name Hermes registers,
    // which other targets may not know the tool by.
    patterns[pattern] = edited;
    for (const rule of rules) followedRows.add(rule);
  }
  return { canonicalActions, followedRows };
}

/**
 * Read `approvals.tools` back. The rows are authoritative for the canonical
 * rules they were written from: a rule whose row was changed to another
 * restriction follows it, and one whose row was removed or loosened to `allow`
 * is taken out of `permission` (edited in place). A row rulesync did not write becomes
 * the canonical `*` rule that says the same, or stays under
 * `hermes.approvals.tools` when there is none. An `allow` stays there too: in
 * the shared block it would grant the tool to every other target.
 *
 * @returns the value of `hermes.approvals.tools`, `undefined` for none.
 */
export function importToolPolicy({
  config,
  permission,
}: {
  config: Record<string, unknown>;
  permission: Record<string, Record<string, PermissionAction>>;
}): unknown {
  const native = toRecord(config.approvals).tools;
  if (native !== undefined && native !== null && !isRecord(native)) return native;

  const rows = toRecord(native);
  const record = readToolPolicyRecord(config);
  const isUnchanged = (rule: string) => isUnchangedRow({ rows, record, rule });
  const authoredOverride = overrideToolsOf(toRecord(toRecord(config.permissions).rulesync).hermes);

  const { canonicalActions, followedRows } = followEditedRows({ permission, rows, record });

  const override: Record<string, unknown> = {};
  const importRow = (rule: string, value: unknown) => {
    const action = parseVerb(value);
    const categories =
      action === undefined || action === "allow" ? [] : toCanonicalCategories(rule);
    if (action === undefined || categories.length === 0) {
      override[rule] = value;
      return;
    }
    for (const category of categories) {
      const patterns = getOrCreateOwn({ record: permission, key: category, create: () => ({}) });
      if (isStricterAction({ action, existing: patterns[CATCH_ALL_PATTERN] })) {
        patterns[CATCH_ALL_PATTERN] = action;
      }
    }
  };
  for (const [rule, value] of Object.entries(rows)) {
    if (isPrototypePollutionKey(rule)) continue;
    if (followedRows.has(rule) && !Object.hasOwn(authoredOverride, rule)) continue;
    const canonical = isUnchanged(rule)
      ? lookupOwn({ record: canonicalActions, key: rule })
      : undefined;
    if (Object.hasOwn(authoredOverride, rule)) {
      // The canonical rule explains the row, so the override beside it keeps
      // its authored value.
      override[rule] = canonical === parseVerb(value) ? authoredOverride[rule] : value;
      continue;
    }
    const action = parseVerb(value);
    // A row stricter than its canonical rule holds the user's own value.
    const isExplained =
      canonical !== undefined &&
      (action === undefined || !isStricterAction({ action, existing: canonical }));
    if (!isExplained) importRow(rule, value);
  }
  return Object.keys(override).length > 0 ? override : undefined;
}
